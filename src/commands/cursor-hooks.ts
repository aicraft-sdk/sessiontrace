// Cursor agent hooks: install/uninstall/status for Cursor's own hooks file, `~/.cursor/hooks.json` (user) or
// `<project>/.cursor/hooks.json` (project), shaped `{"version":1,"hooks":{"<event>":[{"command":"…"}]}}`.
//
// An earlier version wrote Claude-format hooks into `.cursor/settings.json`, which Cursor never reads for hooks;
// install and uninstall also strip those leftover tokentracker entries (never creating that file).
import { readFile, writeFile, mkdir } from 'fs/promises'
import { dirname, join } from 'path'
import { homeDir } from '../paths.js'
import { acquireLock, releaseLock } from '../optimize/settings-writer.js'
import { CURSOR_ALL_HOOK_EVENTS, CURSOR_CLOUD_HOOK_EVENTS, CURSOR_HOOK_EVENTS, CURSOR_HOOK_MATCHERS } from '../timeline/normalize-cursor.js'
import { isTokentrackerHookCommand } from './hook-ownership.js'

export type CursorHooksFile = Record<string, unknown>
type CursorHookEntry = Record<string, unknown> & { command?: unknown }

export interface CursorInstallReport { added: string[]; alreadyPresent: string[]; removed?: string[] }

/** `local`: hooks for the Cursor app. `cloud`: Cursor cloud agents, where MCP calls arrive through postToolUse. */
export type CursorHookSet = 'local' | 'cloud'

export function cursorHookEvents(set: CursorHookSet): readonly string[] {
  return set === 'cloud' ? CURSOR_CLOUD_HOOK_EVENTS : CURSOR_HOOK_EVENTS
}
export interface CursorUninstallReport { removed: string[] }
export interface CursorHooksStatus { installed: boolean; events: string[] }

export function cursorHooksPath(scope: 'user' | 'project'): string {
  return scope === 'user'
    ? join(homeDir('the Cursor hooks file'), '.cursor', 'hooks.json')
    : join(process.cwd(), '.cursor', 'hooks.json')
}

export function legacyCursorSettingsPath(scope: 'user' | 'project'): string {
  return scope === 'user'
    ? join(homeDir('the Cursor settings file'), '.cursor', 'settings.json')
    : join(process.cwd(), '.cursor', 'settings.json')
}

// Both paths are quoted: on Windows they usually contain spaces (C:\Program Files\nodejs\node.exe).
// A double-quoted path still expands `$` and backticks in sh, so a path holding any of these is refused rather than
// half-escaped.
const UNSAFE_IN_QUOTES = /["$`\\]/

export function quoteCommandPath(path: string, label: string): string {
  if (!path) throw new Error(`cannot build the Cursor hook command: the ${label} path is unknown; pass --command`)
  const posixPart = process.platform === 'win32' ? path.replace(/\\/g, '') : path
  if (UNSAFE_IN_QUOTES.test(posixPart)) {
    throw new Error(`cannot build the Cursor hook command: the ${label} path contains a quote, $, backtick or backslash (${path}); pass --command`)
  }
  return `"${path}"`
}

export function defaultCursorBaseCommand(): string {
  return `${quoteCommandPath(process.execPath, 'node')} ${quoteCommandPath(process.argv[1] ?? '', 'tokentracker cli.js')}`
}

// Seconds Cursor waits for our hook at most. Cursor has no async hooks, so this caps how long a stuck capture (a slow
// disk, a locked index) can hold up the agent; the handler is fail-open, so a timeout loses one event and nothing else.
export const CURSOR_HOOK_TIMEOUT_S = 5

export function cursorHookCommand(baseCommand: string, event: string): string {
  return `${baseCommand} hook-handler --provider cursor --event ${event}`
}

const isOurs = (entry: unknown): boolean =>
  typeof entry === 'object' && entry !== null && typeof (entry as CursorHookEntry).command === 'string'
  && isTokentrackerHookCommand((entry as CursorHookEntry).command as string)

function hooksObject(file: CursorHooksFile, create: boolean): Record<string, unknown> | undefined {
  const hooks = file['hooks']
  if (hooks === undefined) {
    if (!create) return undefined
    file['hooks'] = {}
    return file['hooks'] as Record<string, unknown>
  }
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) {
    throw new Error('Cursor hooks file: "hooks" is not an object; refusing to modify it')
  }
  return hooks as Record<string, unknown>
}

function entriesFor(hooks: Record<string, unknown>, event: string): unknown[] | undefined {
  const entries = hooks[event]
  if (entries === undefined) return undefined
  if (!Array.isArray(entries)) throw new Error(`Cursor hooks file: hooks.${event} is not a list; refusing to modify it`)
  return entries
}

/**
 * Pure: adds (or refreshes) our entry for each observe-only event of `set`, and removes our entries from events
 * that only the other set uses, so switching between local and cloud never records an MCP call twice. Mutates `file`.
 */
export function installCursorHooks(file: CursorHooksFile, baseCommand: string, set: CursorHookSet = 'local'): CursorInstallReport {
  const wanted = cursorHookEvents(set)
  const report: CursorInstallReport = { added: [], alreadyPresent: [], removed: [] }
  // Validate everything first so a malformed file is never half-modified.
  const existing = hooksObject(file, false)
  if (existing) for (const event of CURSOR_ALL_HOOK_EVENTS) entriesFor(existing, event)
  if (file['version'] === undefined) file['version'] = 1
  const hooks = existing ?? hooksObject(file, true)!
  for (const event of wanted) {
    const entries = entriesFor(hooks, event) ?? []
    const command = cursorHookCommand(baseCommand, event)
    const matcher = CURSOR_HOOK_MATCHERS[event]
    const ours = entries.filter(isOurs) as CursorHookEntry[]
    if (ours.length > 0) {
      for (const entry of ours) {
        entry.command = command
        entry['timeout'] = CURSOR_HOOK_TIMEOUT_S
        if (matcher !== undefined) entry['matcher'] = matcher
      }
      report.alreadyPresent.push(event)
    } else {
      entries.push(matcher !== undefined ? { command, timeout: CURSOR_HOOK_TIMEOUT_S, matcher } : { command, timeout: CURSOR_HOOK_TIMEOUT_S })
      report.added.push(event)
    }
    hooks[event] = entries
  }
  for (const event of CURSOR_ALL_HOOK_EVENTS) {
    if (wanted.includes(event)) continue
    const entries = entriesFor(hooks, event)
    if (!entries) continue
    const kept = entries.filter((e) => !isOurs(e))
    if (kept.length === entries.length) continue
    report.removed!.push(event)
    if (kept.length > 0) hooks[event] = kept
    else delete hooks[event]
  }
  return report
}

/** Pure: removes only our entries; drops emptied event lists and an emptied `hooks`. Mutates `file`. */
export function uninstallCursorHooks(file: CursorHooksFile): CursorUninstallReport {
  const report: CursorUninstallReport = { removed: [] }
  const hooks = hooksObject(file, false)
  if (!hooks) return report
  for (const event of Object.keys(hooks)) {
    const entries = hooks[event]
    if (!Array.isArray(entries)) continue
    const kept = entries.filter((e) => !isOurs(e))
    if (kept.length === entries.length) continue
    report.removed.push(event)
    if (kept.length > 0) hooks[event] = kept
    else delete hooks[event]
  }
  if (Object.keys(hooks).length === 0) delete file['hooks']
  // Report in the canonical event order, whatever order the file lists them in.
  const rank = (e: string) => { const i = (CURSOR_ALL_HOOK_EVENTS as readonly string[]).indexOf(e); return i < 0 ? Infinity : i }
  report.removed.sort((a, b) => rank(a) - rank(b))
  return report
}

/** Pure: which observe-only events currently carry our entry. */
export function cursorHooksStatus(file: CursorHooksFile): CursorHooksStatus {
  const hooks = file['hooks']
  const events: string[] = []
  if (typeof hooks === 'object' && hooks !== null && !Array.isArray(hooks)) {
    for (const event of CURSOR_ALL_HOOK_EVENTS) {
      const entries = (hooks as Record<string, unknown>)[event]
      if (Array.isArray(entries) && entries.some(isOurs)) events.push(event)
    }
  }
  return { installed: events.length > 0, events }
}

/** Pure: strips our entries from a legacy Claude-format `{hooks:{Event:[{hooks:[{command}]}]}}` object. */
export function removeLegacyCursorEntries(settings: Record<string, unknown>): string[] {
  const hooks = settings['hooks']
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) return []
  const removed: string[] = []
  const byEvent = hooks as Record<string, unknown>
  for (const event of Object.keys(byEvent)) {
    const groups = byEvent[event]
    if (!Array.isArray(groups)) continue
    let changed = false
    const kept: unknown[] = []
    for (const group of groups) {
      const inner = (group as { hooks?: unknown } | null)?.hooks
      if (!Array.isArray(inner)) { kept.push(group); continue }
      const remaining = inner.filter((h) => !isOurs(h))
      if (remaining.length !== inner.length) changed = true
      if (remaining.length > 0) kept.push({ ...(group as object), hooks: remaining })
    }
    if (!changed) continue
    removed.push(event)
    if (kept.length > 0) byEvent[event] = kept
    else delete byEvent[event]
  }
  if (Object.keys(byEvent).length === 0) delete settings['hooks']
  return removed
}

/** Missing or blank → `{}`. Invalid JSON or a non-object throws, so a file we cannot read is never overwritten. */
export async function readCursorHooksFile(path: string): Promise<CursorHooksFile> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  if (!raw.trim()) return {}
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object; refusing to modify it`)
  }
  return parsed as CursorHooksFile
}

export async function writeCursorHooksFile(path: string, file: CursorHooksFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(file, null, 2) + '\n', 'utf8')
}

async function withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = await acquireLock(path)
  try {
    return await fn()
  } finally {
    await releaseLock(lockPath)
  }
}

// Best-effort: the legacy file is only rewritten when it exists, parses as JSON and actually held our entries.
async function cleanLegacyFile(legacyPath: string | undefined): Promise<string[]> {
  if (!legacyPath) return []
  let raw: string
  try {
    raw = await readFile(legacyPath, 'utf8')
  } catch {
    return []
  }
  let settings: unknown
  try { settings = JSON.parse(raw) } catch { return [] }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return []
  return withLock(legacyPath, async () => {
    // Re-read under the lock so a concurrent writer's change is not lost.
    let fresh: Record<string, unknown>
    try { fresh = JSON.parse(await readFile(legacyPath, 'utf8')) as Record<string, unknown> } catch { return [] }
    if (typeof fresh !== 'object' || fresh === null || Array.isArray(fresh)) return []
    const removed = removeLegacyCursorEntries(fresh)
    if (removed.length > 0) await writeFile(legacyPath, JSON.stringify(fresh, null, 2) + '\n', 'utf8')
    return removed
  })
}

export async function installCursorHooksLocked(
  path: string,
  baseCommand: string = defaultCursorBaseCommand(),
  legacyPath?: string,
  set: CursorHookSet = 'local',
): Promise<CursorInstallReport & { legacyRemoved: string[] }> {
  await mkdir(dirname(path), { recursive: true })
  const report = await withLock(path, async () => {
    const file = await readCursorHooksFile(path)
    const r = installCursorHooks(file, baseCommand, set)
    await writeCursorHooksFile(path, file)
    return r
  })
  return { ...report, legacyRemoved: await cleanLegacyFile(legacyPath) }
}

export async function uninstallCursorHooksLocked(
  path: string,
  legacyPath?: string,
): Promise<CursorUninstallReport & { legacyRemoved: string[] }> {
  const report = await withLock(path, async () => {
    const file = await readCursorHooksFile(path)
    const r = uninstallCursorHooks(file)
    if (r.removed.length > 0) await writeCursorHooksFile(path, file)
    return r
  }).catch((err: NodeJS.ErrnoException) => {
    // No .cursor directory at all: nothing is installed, so there is nothing to lock or remove.
    if (err.code === 'ENOENT') return { removed: [] }
    throw err
  })
  return { ...report, legacyRemoved: await cleanLegacyFile(legacyPath) }
}
