import type { Command } from 'commander'
import { readFile, writeFile, mkdir } from 'fs/promises'
import { homeDir } from '../paths.js'
import { dirname, join } from 'path'

import { acquireLock, releaseLock } from '../optimize/settings-writer.js'
import { isTokentrackerHookCommand } from './hook-ownership.js'
import { CLAUDE_HOOK_EVENTS, isAsyncClaudeHookEvent } from './claude-hook-events.js'
import { describeGitExclude, excludeFromGit } from './git-exclude.js'
import {
  cursorHooksPath,
  legacyCursorSettingsPath,
  cursorHookCommand,
  defaultCursorBaseCommand,
  installCursorHooks,
  uninstallCursorHooks,
  cursorHooksStatus,
  installCursorHooksLocked,
  uninstallCursorHooksLocked,
  readCursorHooksFile,
  writeCursorHooksFile,
} from './cursor-hooks.js'

const HOOK_EVENTS = CLAUDE_HOOK_EVENTS

export type HookProviderName = 'claude' | 'cursor'

// We tag our hook entries by the command substring so install/uninstall
// can identify exactly the entries we own without modifying any others.
const TOKENTRACKER_TAG = 'tokentracker hook-handler'

// Claude Code's hooks-in-settings.json shape (loose, since the format
// is owner-extensible — we deliberately avoid imposing any schema on
// fields we don't manage).
type ClaudeHookEntry = { type: 'command'; command: string; async?: boolean }
type ClaudeHookGroup = { matcher?: string; hooks: ClaudeHookEntry[] }
type ClaudeSettings = {
  hooks?: Partial<Record<string, ClaudeHookGroup[]>>
  [k: string]: unknown
}

function settingsPath(scope: 'user' | 'project'): string {
  return scope === 'user'
    ? join(homeDir('the Claude settings file'), '.claude', 'settings.json')
    : join(process.cwd(), '.claude', 'settings.json')
}

async function readSettingsFile(path: string): Promise<ClaudeSettings> {
  try {
    const raw = await readFile(path, 'utf8')
    if (!raw.trim()) return {}
    return JSON.parse(raw) as ClaudeSettings
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
}

async function writeSettingsFile(path: string, data: ClaudeSettings): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

function isTokentrackerCommand(cmd: string): boolean {
  // TOKENTRACKER_TAG alone misses the default `<node> <…/tokentracker/cli.js>` base command.
  return cmd.includes(TOKENTRACKER_TAG) || isTokentrackerHookCommand(cmd)
}

function isContextTimelinePyCommand(cmd: string): boolean {
  return /context-timeline\.py/.test(cmd)
}

// Our entry for one event: async (Claude Code does not wait for it) except for the end-of-turn events.
function ourHookEntry(event: string, command: string): ClaudeHookEntry {
  return isAsyncClaudeHookEvent(event) ? { type: 'command', command, async: true } : { type: 'command', command }
}

// Bring an existing entry of ours up to date: command and async flag (entries written before async hooks had none).
function refreshOurHook(hook: ClaudeHookEntry, event: string, command: string): void {
  if (hook.command !== command) hook.command = command
  if (isAsyncClaudeHookEvent(event)) hook.async = true
  else delete hook.async
}

function tokentrackerCommandFor(event: string, baseCommand: string): string {
  // baseCommand is "tokentracker" by default; users can override via
  // --command if their binary is named differently or not on PATH.
  return `${baseCommand} hook-handler --event ${event}`
}

type InstallReport = {
  added: string[]
  migrated: string[]
  alreadyPresent: string[]
}

export function installHooks(
  settings: ClaudeSettings,
  baseCommand: string = 'tokentracker',
  options: { migrateContextTimelinePy?: boolean } = { migrateContextTimelinePy: true },
): InstallReport {
  const report: InstallReport = { added: [], migrated: [], alreadyPresent: [] }
  if (!settings.hooks) settings.hooks = {}
  for (const event of HOOK_EVENTS) {
    const groups = (settings.hooks[event] ?? []) as ClaudeHookGroup[]
    const ourCommand = tokentrackerCommandFor(event, baseCommand)
    let foundOurs = false
    let migrated = false
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (typeof hook.command === 'string' && isTokentrackerCommand(hook.command)) {
          // Update in case the baseCommand changed (e.g. user moved the bin).
          refreshOurHook(hook, event, ourCommand)
          foundOurs = true
        } else if (
          options.migrateContextTimelinePy
          && typeof hook.command === 'string'
          && isContextTimelinePyCommand(hook.command)
        ) {
          hook.type = 'command'
          refreshOurHook(hook, event, ourCommand)
          migrated = true
          foundOurs = true
        }
      }
    }
    if (foundOurs) {
      if (migrated) report.migrated.push(event)
      else report.alreadyPresent.push(event)
      settings.hooks[event] = groups
      continue
    }
    groups.push({
      matcher: '*',
      hooks: [ourHookEntry(event, ourCommand)],
    })
    settings.hooks[event] = groups
    report.added.push(event)
  }
  return report
}

type UninstallReport = { removed: string[] }

export function uninstallHooks(settings: ClaudeSettings): UninstallReport {
  const report: UninstallReport = { removed: [] }
  if (!settings.hooks) return report
  for (const event of HOOK_EVENTS) {
    const groups = settings.hooks[event] as ClaudeHookGroup[] | undefined
    if (!groups) continue
    let removed = false
    const cleanedGroups: ClaudeHookGroup[] = []
    for (const group of groups) {
      const remainingHooks = (group.hooks ?? []).filter((h) => {
        if (typeof h.command === 'string' && isTokentrackerCommand(h.command)) {
          removed = true
          return false
        }
        return true
      })
      if (remainingHooks.length > 0) {
        cleanedGroups.push({ ...group, hooks: remainingHooks })
      }
    }
    if (cleanedGroups.length > 0) {
      settings.hooks[event] = cleanedGroups
    } else {
      delete settings.hooks[event]
    }
    if (removed) report.removed.push(event)
  }
  if (settings.hooks && Object.keys(settings.hooks).length === 0) {
    delete settings.hooks
  }
  return report
}

// REM-FIX round 3, CRITICAL: this module used to read -> mutate -> write
// settings.json with no locking at all, even though `optimize/settings-writer.ts`
// (`writeSettingsPatch`) does the exact same read-merge-write against the
// identical path under a real cross-process lock. The two could silently
// race and overwrite each other. These locked wrappers serialize this
// module's own read-mutate-write against that same lock (keyed on the same
// settings path via `acquireLock`/`releaseLock`, exported from
// settings-writer.ts for exactly this purpose), so a `tokentracker
// init-hooks` run can never clobber — or be clobbered by — a concurrent
// `optimize --apply-settings` run. Mirrors `writeSettingsPatch`'s
// lock-then-critical-section shape.
export async function installHooksLocked(
  path: string,
  baseCommand: string = 'tokentracker',
  options: { migrateContextTimelinePy?: boolean } = { migrateContextTimelinePy: true },
): Promise<InstallReport> {
  await mkdir(dirname(path), { recursive: true })
  const lockPath = await acquireLock(path)
  try {
    const settings = await readSettingsFile(path)
    const report = installHooks(settings, baseCommand, options)
    await writeSettingsFile(path, settings)
    return report
  } finally {
    await releaseLock(lockPath)
  }
}

export async function uninstallHooksLocked(path: string): Promise<UninstallReport> {
  await mkdir(dirname(path), { recursive: true })
  const lockPath = await acquireLock(path)
  try {
    const settings = await readSettingsFile(path)
    const report = uninstallHooks(settings)
    await writeSettingsFile(path, settings)
    return report
  } finally {
    await releaseLock(lockPath)
  }
}

// ─── Multi-provider abstraction ────────────────────────────────────────────
// The Claude path above (installHooks/uninstallHooks) is the original
// single-provider implementation. Cursor keeps its hooks in its own file and
// format (.cursor/hooks.json, see cursor-hooks.ts); the provider functions
// below delegate to that module for provider 'cursor'.

export interface HookProvider {
  name: HookProviderName
  resolveSettingsPath(scope: 'user' | 'project'): string
  readSettings(path: string): Promise<Record<string, unknown>>
  writeSettings(path: string, settings: Record<string, unknown>): Promise<void>
  buildEventCommand(baseCmd: string, event: string): string
  matchesOurCommand(cmd: string): boolean
}

export const claudeHookProvider: HookProvider = {
  name: 'claude',
  resolveSettingsPath(scope) {
    return settingsPath(scope)
  },
  async readSettings(path) {
    return (await readSettingsFile(path)) as Record<string, unknown>
  },
  async writeSettings(path, settings) {
    await writeSettingsFile(path, settings as ClaudeSettings)
  },
  buildEventCommand(baseCmd, event) {
    return `${baseCmd} hook-handler --event ${event}`
  },
  matchesOurCommand: isTokentrackerCommand,
}

export const cursorHookProvider: HookProvider = {
  name: 'cursor',
  resolveSettingsPath(scope) {
    return cursorHooksPath(scope)
  },
  async readSettings(path) {
    return readCursorHooksFile(path)
  },
  async writeSettings(path, settings) {
    await writeCursorHooksFile(path, settings)
  },
  buildEventCommand(baseCmd, event) {
    return cursorHookCommand(baseCmd, event)
  },
  matchesOurCommand: isTokentrackerHookCommand,
}

function getProvider(name: HookProviderName): HookProvider {
  return name === 'cursor' ? cursorHookProvider : claudeHookProvider
}

/**
 * Install tokentracker hooks for the given provider into a settings object.
 * Mutates `settings`. The caller is responsible for persisting via
 * `provider.writeSettings`.
 */
export function installHooksForProvider(
  provider: HookProviderName,
  settings: Record<string, unknown>,
  baseCommand: string,
): InstallReport {
  if (provider === 'cursor') return { ...installCursorHooks(settings, baseCommand), migrated: [] }
  const prov = getProvider(provider)
  const tt = settings as ClaudeSettings
  const report: InstallReport = { added: [], migrated: [], alreadyPresent: [] }
  if (!tt.hooks) tt.hooks = {}
  for (const event of HOOK_EVENTS) {
    const groups = (tt.hooks[event] ?? []) as ClaudeHookGroup[]
    const ourCommand = prov.buildEventCommand(baseCommand, event)
    let foundOurs = false
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (typeof hook.command === 'string' && prov.matchesOurCommand(hook.command)) {
          refreshOurHook(hook, event, ourCommand)
          foundOurs = true
        }
      }
    }
    if (foundOurs) {
      report.alreadyPresent.push(event)
      tt.hooks[event] = groups
      continue
    }
    groups.push({ matcher: '*', hooks: [ourHookEntry(event, ourCommand)] })
    tt.hooks[event] = groups
    report.added.push(event)
  }
  return report
}

/**
 * Remove tokentracker entries for the given provider from a settings object.
 * Mutates `settings`. The caller is responsible for persisting.
 */
export function uninstallHooksForProvider(
  provider: HookProviderName,
  settings: Record<string, unknown>,
): UninstallReport {
  if (provider === 'cursor') return uninstallCursorHooks(settings)
  const prov = getProvider(provider)
  const tt = settings as ClaudeSettings
  const report: UninstallReport = { removed: [] }
  if (!tt.hooks) return report
  for (const event of HOOK_EVENTS) {
    const groups = tt.hooks[event] as ClaudeHookGroup[] | undefined
    if (!groups) continue
    let removed = false
    const cleaned: ClaudeHookGroup[] = []
    for (const group of groups) {
      const remaining = (group.hooks ?? []).filter((h) => {
        if (typeof h.command === 'string' && prov.matchesOurCommand(h.command)) {
          removed = true
          return false
        }
        return true
      })
      if (remaining.length > 0) cleaned.push({ ...group, hooks: remaining })
    }
    if (cleaned.length > 0) tt.hooks[event] = cleaned
    else delete tt.hooks[event]
    if (removed) report.removed.push(event)
  }
  if (tt.hooks && Object.keys(tt.hooks).length === 0) delete tt.hooks
  return report
}

export interface HooksStatus {
  installed: boolean
  events: string[]
  settingsPath: string
}

/**
 * Inspect a settings object and report which of our hook entries are present.
 * Pure function — does not read from disk; the caller must pass the parsed
 * settings (or `{}` if the file is missing/unreadable).
 */
export function getHooksStatus(
  provider: HookProviderName,
  scope: 'user' | 'project',
  settings: Record<string, unknown>,
): HooksStatus {
  const prov = getProvider(provider)
  if (provider === 'cursor') return { ...cursorHooksStatus(settings), settingsPath: prov.resolveSettingsPath(scope) }
  const tt = settings as ClaudeSettings
  const events: string[] = []
  for (const event of HOOK_EVENTS) {
    const groups = (tt.hooks?.[event] ?? []) as ClaudeHookGroup[]
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (typeof hook.command === 'string' && prov.matchesOurCommand(hook.command)) {
          events.push(event)
        }
      }
    }
  }
  return {
    installed: events.length > 0,
    events,
    settingsPath: prov.resolveSettingsPath(scope),
  }
}

async function gitExclude(path: string): Promise<void> {
  try {
    console.log(`init-hooks: ${describeGitExclude(await excludeFromGit(path), path)}`)
  } catch (err) {
    console.error(`init-hooks: could not keep ${path} out of git (${(err as Error).message})`)
    process.exitCode = 1
  }
}

async function runCursorInitHooks(opts: { uninstall?: boolean; scope: 'user' | 'project'; command?: string; cloud?: boolean; gitExclude?: boolean }): Promise<void> {
  const path = cursorHooksPath(opts.scope)
  const legacyPath = legacyCursorSettingsPath(opts.scope)
  const legacyNote = (removed: string[]) => (removed.length > 0 ? `; removed old tokentracker entries for ${removed.join(', ')} from ${legacyPath}` : '')
  if (opts.uninstall) {
    const report = await uninstallCursorHooksLocked(path, legacyPath)
    const main = report.removed.length === 0
      ? `no tokentracker hooks were present in ${path}`
      : `removed tokentracker hooks for ${report.removed.join(', ')} from ${path}`
    console.log(`init-hooks: ${main}${legacyNote(report.legacyRemoved)}`)
    return
  }
  const report = await installCursorHooksLocked(path, opts.command ?? defaultCursorBaseCommand(), legacyPath, opts.cloud ? 'cloud' : 'local')
  const summary: string[] = []
  if (report.added.length > 0) summary.push(`added: ${report.added.join(', ')}`)
  if (report.alreadyPresent.length > 0) summary.push(`already present: ${report.alreadyPresent.join(', ')}`)
  if (report.removed && report.removed.length > 0) summary.push(`removed (${opts.cloud ? 'local' : 'cloud'}-only): ${report.removed.join(', ')}`)
  console.log(`init-hooks: ${summary.join('; ') || 'no changes'} (${path})${legacyNote(report.legacyRemoved)}`)
  if (opts.gitExclude) await gitExclude(path)
  console.log(opts.cloud
    ? 'init-hooks: Cursor cloud agents load this file when the agent starts; sessions appear as cursor-… in `sessiontrace serve`.'
    : 'init-hooks: restart Cursor so it loads the new hooks; sessions appear as cursor-… in `sessiontrace serve`.')
}

export function register(program: Command): void {
  program
    .command('init-hooks')
    .description('Install (or remove with --uninstall) Claude Code or Cursor hooks that feed the tokentracker timeline.')
    .option('--provider <provider>', '"claude" (default, Claude Code settings.json) or "cursor" (Cursor hooks.json)', 'claude')
    .option('--uninstall', 'Remove tokentracker hook entries (leaves any non-tokentracker hooks intact)')
    .option('--scope <scope>', '"user" (default: ~/.claude/settings.json, or ~/.cursor/hooks.json with --provider cursor) or "project" (./.claude/settings.json, or ./.cursor/hooks.json)', 'user')
    .option('--command <cmd>', 'Base command to invoke (default: a fully-qualified node + script path so the hook works without tokentracker on $PATH). Pass "tokentracker" if you have it on PATH and prefer the short form.')
    .option('--no-migrate', 'Do not auto-replace existing context-timeline.py hook entries')
    .option('--git-exclude', 'With --scope project: keep the hooks file out of git in this clone only (adds it to .git/info/exclude, or marks a tracked file skip-worktree), so it is never committed')
    .option('--cloud', 'Cursor cloud agents (with --provider cursor): project scope, MCP calls through postToolUse (afterMCPExecution never fires there), and --git-exclude. Run it from the repository root in the environment\'s start command')
    .action(async (opts: { provider: string; uninstall?: boolean; scope: string; command?: string; migrate?: boolean; gitExclude?: boolean; cloud?: boolean }, cmd: Command) => {
      if (opts.provider !== 'claude' && opts.provider !== 'cursor') {
        console.error(`init-hooks: --provider must be "claude" or "cursor"; got "${opts.provider}"`)
        process.exit(1)
      }
      if (opts.cloud) {
        if (opts.provider !== 'cursor') {
          console.error('init-hooks: --cloud is for Cursor cloud agents; pass --provider cursor')
          process.exit(1)
        }
        // Cloud agents never load ~/.cursor/hooks.json, so --cloud means the project file.
        if (cmd.getOptionValueSource('scope') === 'cli' && opts.scope !== 'project') {
          console.error('init-hooks: --cloud writes the project hooks file (cloud agents ignore ~/.cursor/hooks.json); drop --scope or pass --scope project')
          process.exit(1)
        }
        opts.scope = 'project'
        opts.gitExclude = true
      }
      if (opts.scope !== 'user' && opts.scope !== 'project') {
        console.error(`init-hooks: --scope must be "user" or "project"; got "${opts.scope}"`)
        process.exit(1)
      }
      if (opts.gitExclude && opts.scope !== 'project') {
        console.error('init-hooks: --git-exclude needs --scope project (a user hooks file is not in any repository)')
        process.exit(1)
      }
      if (opts.provider === 'cursor') {
        await runCursorInitHooks({ uninstall: opts.uninstall, scope: opts.scope, command: opts.command, cloud: opts.cloud, gitExclude: opts.gitExclude && !opts.uninstall })
        return
      }
      const path = settingsPath(opts.scope as 'user' | 'project')
      if (opts.uninstall) {
        const report = await uninstallHooksLocked(path)
        if (report.removed.length === 0) {
          console.log(`init-hooks: no tokentracker hooks were present in ${path}`)
        } else {
          console.log(`init-hooks: removed tokentracker hooks for ${report.removed.join(', ')} from ${path}`)
        }
        return
      }
      // Default to a fully-qualified `node <abs-path-to-cli.js>` so the
      // hook works without `tokentracker` being on the user's PATH.
      // The short form ("tokentracker") only works after a global
      // npm install, which most users haven't done.
      const baseCommand = opts.command ?? `${process.execPath} ${process.argv[1]}`
      const report = await installHooksLocked(path, baseCommand, { migrateContextTimelinePy: opts.migrate !== false })
      const summary: string[] = []
      if (report.added.length > 0) summary.push(`added: ${report.added.join(', ')}`)
      if (report.migrated.length > 0) summary.push(`migrated from context-timeline.py: ${report.migrated.join(', ')}`)
      if (report.alreadyPresent.length > 0) summary.push(`already present: ${report.alreadyPresent.join(', ')}`)
      console.log(`init-hooks: ${summary.join('; ') || 'no changes'} (${path})`)
      if (opts.gitExclude) await gitExclude(path)
    })
}
