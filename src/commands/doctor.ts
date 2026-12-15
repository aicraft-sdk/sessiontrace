// `sessiontrace doctor` — battery of 11 health checks.
// Each check is exported as an async function with injectable deps.
// CLAUDE_CONFIG_DIR env var redirects ~/.claude/ for test isolation.
// Zero new runtime deps. Exits 0 on PASS/WARN, 1 on any FAIL.
import type { Command } from 'commander'
import { readFileSync, statSync, readdirSync, lstatSync, accessSync, existsSync, constants } from 'fs'
import { delimiter, join } from 'path'
import { homedir } from 'os'
import { HomeUnavailableError, cacheDirOrNull, homeConfigDir, usableHome, APP_DIR, LEGACY_APP_DIR } from '../paths.js'
import { CLAUDE_HOOK_EVENTS } from './claude-hook-events.js'
import { isOwnHookCommand } from './hook-ownership.js'

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL'
export type CheckResult = { name: string; status: CheckStatus; hint?: string }

const REQUIRED_HOOK_EVENTS: readonly string[] = CLAUDE_HOOK_EVENTS
const WARN_BYTES = 500 * 1024 * 1024
const FAIL_BYTES = 2 * 1024 * 1024 * 1024
const H24_MS = 24 * 60 * 60 * 1000
const H1_MS = 60 * 60 * 1000

function claudeDir(): string {
  return process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude')
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

async function sumJsonlBytes(dir: string): Promise<number> {
  try {
    let total = 0
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name)
      if (e.isDirectory()) total += await sumJsonlBytes(full)
      else if (e.isFile() && e.name.endsWith('.jsonl')) total += statSync(full).size
    }
    return total
  } catch { return 0 }
}

function tryReadSettings(path: string): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> }
  catch { return null }
}

function walkHookEntries(
  settings: Record<string, unknown>,
  cb: (event: string, cmd: string) => void,
): void {
  const hooks = settings['hooks']
  if (!hooks || typeof hooks !== 'object') return
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      const g = group as { hooks?: unknown[] }
      if (!Array.isArray(g.hooks)) continue
      for (const entry of g.hooks) {
        const e = entry as { type?: string; command?: string }
        if (e.type === 'command' && typeof e.command === 'string') cb(event, e.command)
      }
    }
  }
}

// ─── Check 1: settings.json exists and is valid JSON ─────────────────────────

export type CheckSettingsJsonDeps = { settingsPath?: string }

export async function checkSettingsJson(deps: CheckSettingsJsonDeps = {}): Promise<CheckResult> {
  const name = 'settings.json exists and is valid JSON'
  const path = deps.settingsPath ?? join(claudeDir(), 'settings.json')
  try {
    JSON.parse(readFileSync(path, 'utf8'))
    return { name, status: 'PASS', hint: path }
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    if (e.code === 'ENOENT') return { name, status: 'FAIL', hint: `${path} not found — run: sessiontrace init-hooks` }
    return { name, status: 'FAIL', hint: `Could not parse ${path}: ${e.message}` }
  }
}

// ─── Check 2: hooks registered for every event type ──────────────────────────

export type CheckHooksPresentDeps = { settingsPath?: string }

// Returns true if `cmd` is a hook-handler command covering `ev`.
// Handles both short form ("sessiontrace hook-handler --event Ev") and
// fully-qualified form ("node /path/cli.js hook-handler --event Ev").
function commandCoversEvent(cmd: string, ev: string): boolean {
  return cmd.includes('hook-handler') && (cmd.includes(`--event ${ev}`) || cmd.includes(`--event=${ev}`))
}

export async function checkHooksPresent(deps: CheckHooksPresentDeps = {}): Promise<CheckResult> {
  const name = `sessiontrace hooks registered (all ${REQUIRED_HOOK_EVENTS.length} event types)`
  const path = deps.settingsPath ?? join(claudeDir(), 'settings.json')
  const settings = tryReadSettings(path)
  if (!settings) return { name, status: 'WARN', hint: `Cannot read ${path} — run check 1 first` }
  const covered = new Set<string>()
  walkHookEntries(settings, (ev, cmd) => {
    if (commandCoversEvent(cmd, ev)) covered.add(ev)
  })
  const missing = REQUIRED_HOOK_EVENTS.filter((ev) => !covered.has(ev))
  if (missing.length === 0) return { name, status: 'PASS', hint: `All ${REQUIRED_HOOK_EVENTS.length} event types covered` }
  return { name, status: 'FAIL', hint: `Missing hooks for: ${missing.join(', ')} — run: sessiontrace init-hooks` }
}

// ─── Check 3: hook binary paths exist ────────────────────────────────────────

export type CheckHookBinaryPathsDeps = {
  settingsPath?: string
  resolveBinary?: (cmd: string) => string
  /** @deprecated Use isExecutableFn instead. Kept for backward compatibility. */
  existsFn?: (p: string) => boolean
  isExecutableFn?: (p: string) => boolean
}

function defaultIsExecutable(p: string): boolean {
  try { accessSync(p, constants.X_OK); return true } catch { return false }
}

function defaultIsReadable(p: string): boolean {
  try { accessSync(p, constants.R_OK); return true } catch { return false }
}

// Splits a hook command into words, honouring the double quotes init-hooks puts around paths with spaces.
function commandWords(cmd: string): string[] {
  return [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '')
}

// A bare name (`node`, `sessiontrace`) is resolved through PATH, the way the shell running the hook resolves it.
function onPath(name: string, isExecutable: (p: string) => boolean): boolean {
  const dirs = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  return dirs.some((d) => exts.some((x) => isExecutable(join(d, name + x))))
}

/**
 * What a hook command needs on disk: the program, and the script it runs when the program is node. The script is
 * the part that breaks in practice: a hook installed through `npx` points into the npx cache, which npm prunes.
 */
export function hookCommandTargets(cmd: string): { program: string; script?: string } {
  const words = commandWords(cmd)
  const program = words[0] ?? ''
  const script = words[1] !== undefined && /\.[cm]?js$/.test(words[1]) ? words[1] : undefined
  return script ? { program, script } : { program }
}

export async function checkHookBinaryPaths(deps: CheckHookBinaryPathsDeps = {}): Promise<CheckResult> {
  const name = 'hook binary paths exist'
  const path = deps.settingsPath ?? join(claudeDir(), 'settings.json')
  // isExecutableFn takes precedence; fall back to legacy existsFn; then default
  const isExecutable = deps.isExecutableFn ?? deps.existsFn ?? defaultIsExecutable
  const isReadable = deps.isExecutableFn ?? deps.existsFn ?? defaultIsReadable
  const settings = tryReadSettings(path)
  if (!settings) return { name, status: 'WARN', hint: `Cannot read ${path} — run check 1 first` }
  const missing = new Set<string>()
  let total = 0
  walkHookEntries(settings, (_ev, cmd) => {
    if (deps.resolveBinary) {
      total++
      const bin = deps.resolveBinary(cmd)
      if (!isExecutable(bin)) missing.add(bin)
      return
    }
    // Other tools' hooks are not ours to judge.
    if (!isOwnHookCommand(cmd)) return
    total++
    const { program, script } = hookCommandTargets(cmd)
    const found = /[\\/]/.test(program) ? isExecutable(program) : onPath(program, isExecutable)
    if (!found) missing.add(program)
    if (script !== undefined && !isReadable(script)) missing.add(script)
  })
  if (total === 0) {
    return { name, status: 'WARN', hint: 'No hook command paths found to verify — run: sessiontrace init-hooks' }
  }
  if (missing.size === 0) return { name, status: 'PASS', hint: `${total} hook command(s) checked` }
  return { name, status: 'FAIL', hint: `Hook binary not found: ${[...missing].slice(0, 3).join(', ')} — run: sessiontrace init-hooks` }
}

// ─── Check 4: recent capture (at least 1 JSONL file modified in last 24h) ────

export type CheckRecentCaptureDeps = { eventsDir?: string; nowMs?: number }

export async function checkRecentCapture(deps: CheckRecentCaptureDeps = {}): Promise<CheckResult> {
  const name = 'recent capture (event written in last 24h)'
  const eventsDir = deps.eventsDir ?? join(claudeDir(), 'state', 'context-timeline', 'events')
  const nowMs = deps.nowMs ?? Date.now()
  try {
    const recent = readdirSync(eventsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
      .filter((e) => nowMs - statSync(join(eventsDir, e.name)).mtimeMs < H24_MS)
    if (recent.length > 0) return { name, status: 'PASS', hint: `${recent.length} file(s) written in last 24h` }
    return { name, status: 'WARN', hint: 'No recent capture — verify hook wiring with: sessiontrace init-hooks' }
  } catch {
    return { name, status: 'WARN', hint: `Events dir not found: ${eventsDir} — run: sessiontrace init-hooks` }
  }
}

// ─── Check 5: disk usage of JSONL store ──────────────────────────────────────

export type CheckDiskUsageDeps = {
  eventsDir?: string
  getTotalSizeBytes?: () => Promise<number>
}

export async function checkDiskUsage(deps: CheckDiskUsageDeps = {}): Promise<CheckResult> {
  const name = 'JSONL store disk usage'
  const eventsDir = deps.eventsDir ?? join(claudeDir(), 'state', 'context-timeline', 'events')
  const bytes = await (deps.getTotalSizeBytes ?? (() => sumJsonlBytes(eventsDir)))()
  const human = formatBytes(bytes)
  // No prune command yet (a retention setting is planned). Claude Code sessions stay visible from their transcripts
  // without these files; hook-only sessions (Cursor) are lost with them.
  const prune = `delete files you no longer need in ${eventsDir} (Claude Code sessions stay visible from their transcripts; Cursor sessions captured only by hooks go with their files)`
  if (bytes > FAIL_BYTES) return { name, status: 'FAIL', hint: `${human} used — ${prune}` }
  if (bytes > WARN_BYTES) return { name, status: 'WARN', hint: `${human} used — approaching large store size; ${prune}` }
  return { name, status: 'PASS', hint: `${human} used` }
}

// ─── Check 6: SQLite index exists, is recent, and is queryable ───────────────

export type StatResult = { mtimeMs: number }
export type CheckSqliteIndexDeps = {
  indexPath?: string
  eventsDir?: string
  openDb?: () => Promise<unknown>
  statFn?: (p: string) => StatResult
  nowMs?: number
}

export async function checkSqliteIndex(deps: CheckSqliteIndexDeps = {}): Promise<CheckResult> {
  // Only search and session compare read the index: the timeline, costs, anomalies and `sessiontrace mcp` read the
  // transcripts and hook captures directly. So a missing or stale index is a warning about those two features.
  const name = 'SQLite index (search and compare) exists, recent, and queryable'
  const base = claudeDir()
  const eventsDir = deps.eventsDir ?? join(base, 'state', 'context-timeline', 'events')
  const nowMs = deps.nowMs ?? Date.now()
  const statFn = deps.statFn ?? ((p: string) => statSync(p) as StatResult)

  // Use the same path resolution as production openDb() to avoid stat/open divergence.
  // deps.indexPath allows tests to override; otherwise use defaultIndexDbPath() which
  // reads SESSIONTRACE_INDEX_DB (or TOKENTRACKER_INDEX_DB), then falls back to the canonical location under HOME (it throws
  // HomeUnavailableError without a usable HOME; the CLI gate keeps that from the command line).
  let indexPath: string
  if (deps.indexPath !== undefined) {
    indexPath = deps.indexPath
  } else {
    const { defaultIndexDbPath } = await import('../timeline/index/db.js')
    indexPath = defaultIndexDbPath()
  }

  let indexMtime: number
  try { indexMtime = statFn(indexPath).mtimeMs }
  catch (err) {
    const e = err as NodeJS.ErrnoException
    if (e.code === 'ENOENT') return { name, status: 'WARN', hint: `Index not found — search and compare need it: run sessiontrace reindex` }
    return { name, status: 'WARN', hint: `Cannot stat index: ${e.message}` }
  }

  // refMtime = 0 means "no JSONL files found yet". Initialize to 0, not nowMs.
  // Using nowMs would make Math.max(..., anyPastMtime) always stay at nowMs,
  // turning the staleness check into "is index older than NOW by >1h?" instead of
  // "is index older than latest JSONL by >1h?".
  let refMtime = 0
  try {
    for (const e of readdirSync(eventsDir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        refMtime = Math.max(refMtime, statFn(join(eventsDir, e.name)).mtimeMs)
      }
    }
  } catch { /* events dir missing — no JSONL files */ }

  // Staleness: index is stale if it is more than 1h older than the most recent JSONL.
  // Skip the check when refMtime === 0 (no JSONL files exist yet).
  if (refMtime > 0 && indexMtime < refMtime - H1_MS) {
    const behind = Math.round((refMtime - indexMtime) / 60000)
    return { name, status: 'WARN', hint: `SQLite index is ${behind}min behind the hook captures — search and compare miss that part: run sessiontrace reindex` }
  }

  // Verify the index is actually queryable. Run a minimal SELECT 1 probe via a
  // custom openDb dep (in tests) or via the real DB module (in production).
  const doOpen = deps.openDb ?? (async () => {
    const { openDb: realOpenDb, defaultIndexDbPath } = await import('../timeline/index/db.js')
    const db = realOpenDb(defaultIndexDbPath())
    // Probe: verify we can actually execute a query (catches corrupt files that open but
    // fail on first query, e.g. SQLITE_NOTADB with WAL-only file).
    db.prepare('SELECT 1').get()
    if (typeof db.close === 'function') db.close()
  })
  try { await doOpen() }
  catch (err) {
    return { name, status: 'FAIL', hint: `Index is corrupt: ${(err as Error).message} — run: sessiontrace reindex --full` }
  }
  return { name, status: 'PASS', hint: 'Index is present, recent, and queryable' }
}

// ─── Check 7: pricing cache freshness ────────────────────────────────────────

export type CheckPricingCacheDeps = {
  cacheDir?: string
  nowMs?: number
  getFileMtimesMs?: () => Promise<number[]>
}

export async function checkPricingCache(deps: CheckPricingCacheDeps = {}): Promise<CheckResult> {
  const name = 'pricing cache fresh (< 24h)'
  const cacheDir = deps.cacheDir ?? cacheDirOrNull()
  if (cacheDir === null) {
    return { name, status: 'WARN', hint: 'cache dir unavailable (the home directory is empty or not an absolute path and TOKENTRACKER_CACHE_DIR is not set)' }
  }
  const nowMs = deps.nowMs ?? Date.now()
  const getMtimes = deps.getFileMtimesMs ?? (async () => {
    try {
      return readdirSync(cacheDir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => statSync(join(cacheDir, e.name)).mtimeMs)
    } catch { return [] }
  })
  const fresh = (await getMtimes()).filter((mt) => nowMs - mt < H24_MS)
  if (fresh.length > 0) return { name, status: 'PASS', hint: `${fresh.length} fresh cache file(s) in ${cacheDir}` }
  return { name, status: 'WARN', hint: 'Pricing cache is stale or missing — will refetch on next run' }
}

// ─── Check 8: config file readable ───────────────────────────────────────────

export type CheckConfigReadableDeps = { configPath?: string }

export async function checkConfigReadable(deps: CheckConfigReadableDeps = {}): Promise<CheckResult> {
  const name = 'config.json readable and valid'
  try {
    const configPath = deps.configPath ?? join(homeConfigDir(), 'config.json')
    return parseConfigFile(name, configPath)
  } catch (err) {
    if (err instanceof HomeUnavailableError) return { name, status: 'PASS', hint: 'Config file not present (optional)' }
    throw err
  }
}

function parseConfigFile(name: string, configPath: string): CheckResult {
  try {
    JSON.parse(readFileSync(configPath, 'utf8'))
    return { name, status: 'PASS', hint: `${configPath} is valid JSON` }
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    if (e.code === 'ENOENT') return { name, status: 'PASS', hint: 'Config file not present (optional)' }
    return { name, status: 'FAIL', hint: `Cannot parse ${configPath}: ${e.message}` }
  }
}

// ─── Check 9: no *.jsonl symlinks under projects/ ────────────────────────────

export type CheckSubagentSymlinksDeps = { projectsDir?: string }

function findJsonlSymlinks(dir: string): string[] {
  const found: string[] = []
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name)
      if (e.isDirectory()) found.push(...findJsonlSymlinks(full))
      else if (e.name.endsWith('.jsonl') && lstatSync(full).isSymbolicLink()) found.push(full)
    }
  } catch { /* inaccessible — skip */ }
  return found
}

export async function checkSubagentSymlinks(deps: CheckSubagentSymlinksDeps = {}): Promise<CheckResult> {
  const name = 'no *.jsonl symlinks under projects/ (security)'
  const projectsDir = deps.projectsDir ?? join(claudeDir(), 'projects')
  try { readdirSync(projectsDir) }
  catch { return { name, status: 'PASS', hint: 'projects/ directory not found (no sessions yet)' } }
  const symlinks = findJsonlSymlinks(projectsDir)
  if (symlinks.length === 0) return { name, status: 'PASS', hint: 'No symlinked JSONL files found' }
  return { name, status: 'FAIL', hint: `Symlinked JSONL file(s): ${symlinks.slice(0, 3).join(', ')} — remove symlinks (security risk)` }
}

// ─── Check 10: Node.js version >= 22.0.0 ─────────────────────────────────────

export type CheckNodeVersionDeps = { nodeVersion?: string }

export async function checkNodeVersion(deps: CheckNodeVersionDeps = {}): Promise<CheckResult> {
  const name = 'Node.js version >= 22.0.0'
  const versionStr = deps.nodeVersion ?? process.version
  const match = versionStr.match(/^v?(\d+)\./)
  if (!match) return { name, status: 'FAIL', hint: `Cannot parse Node version: ${versionStr}` }
  if (parseInt(match[1], 10) >= 22) return { name, status: 'PASS', hint: `Running ${versionStr} (>= 22.0.0)` }
  return { name, status: 'FAIL', hint: `Running ${versionStr} — node:sqlite requires Node >= 22.0.0` }
}

// ─── Check 11: data folders under the sessiontrace name ───────────────────────

export type CheckDataFoldersDeps = { home?: string | null; isRealDir?: (p: string) => boolean; exists?: (p: string) => boolean }

/** The old ~/.cache/tokentracker and ~/.config/tokentracker folders are moved once; report one left behind. */
export async function checkDataFolders(deps: CheckDataFoldersDeps = {}): Promise<CheckResult> {
  const name = 'data folders (~/.cache/sessiontrace, ~/.config/sessiontrace)'
  const home = deps.home === undefined ? usableHome() : deps.home
  if (home === null) return { name, status: 'WARN', hint: 'no usable home directory' }
  const isRealDir = deps.isRealDir ?? ((p: string) => { try { return lstatSync(p).isDirectory() } catch { return false } })
  const exists = deps.exists ?? existsSync
  const notes: string[] = []
  for (const kind of ['.cache', '.config']) {
    const legacy = join(home, kind, LEGACY_APP_DIR)
    const current = join(home, kind, APP_DIR)
    if (!isRealDir(legacy)) continue // absent, or the link left after the move
    if (exists(current)) notes.push(`${legacy} is left over next to ${current} (which is used): delete it when you no longer need it`)
    else notes.push(`${legacy} has not moved to ${current} yet (still used): run any sessiontrace command, such as sessiontrace status`)
  }
  if (notes.length === 0) return { name, status: 'PASS', hint: 'Using the sessiontrace folders' }
  return { name, status: 'WARN', hint: notes.join('; ') }
}

// ─── Run all 11 checks ────────────────────────────────────────────────────────

async function runAllChecks(): Promise<CheckResult[]> {
  return Promise.all([
    checkSettingsJson(),
    checkHooksPresent(),
    checkHookBinaryPaths(),
    checkRecentCapture(),
    checkDiskUsage(),
    checkSqliteIndex(),
    checkPricingCache(),
    checkConfigReadable(),
    checkSubagentSymlinks(),
    checkNodeVersion(),
    checkDataFolders(),
  ])
}

// ─── Format human-readable output ────────────────────────────────────────────

function formatHuman(results: CheckResult[]): string {
  return results.map((r) => {
    const icon = r.status === 'PASS' ? '✓' : r.status === 'FAIL' ? '✗' : '⚠'
    const hint = r.hint ? `  ${r.hint}` : ''
    return `${icon} ${r.status.padEnd(4)}  ${r.name}${hint}`
  }).join('\n')
}

// ─── Commander registration ───────────────────────────────────────────────────

export function register(program: Command): void {
  program
    .command('doctor')
    .description('Run a battery of health checks to surface misconfigurations and prevent silent hook outages')
    .option('--json', 'Output results as a JSON array to stdout')
    .action(async (opts: { json?: boolean }) => {
      const results = await runAllChecks()
      if (Boolean(opts.json)) {
        console.log(JSON.stringify(results, null, 2))
      } else {
        console.log(formatHuman(results))
      }
      if (results.some((r) => r.status === 'FAIL')) process.exitCode = 1
    })
}
