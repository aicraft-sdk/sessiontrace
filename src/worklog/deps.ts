import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readConfig, type TokentrackerConfig } from '../config.js'
import { HomeUnavailableError, cacheDir, cacheDirOrNull, configDir, configDirOrNull, homeDir, homeProblem, usableHome } from '../paths.js'
import { getClaudeDir } from '../providers/claude.js'
import { getCursorDbPath } from '../providers/cursor.js'
import { getAttributionDbPath, getCursorAgentBaseDir } from '../providers/cursor-agent.js'
import type { ExcludeContext, Probe } from './project-root.js'
import { defaultProbe, excludeContextOf } from './project-root.js'
import { detectRecapCli, nodeRecapExec, type RecapCli, type RecapExec } from './recap-cli.js'

// Env/config boundary (purity map): the ONLY worklog module that reads
// process.env, homedir() or readConfig(). Everything else receives a
// WorklogDeps. Later phases extend this interface here and nowhere else
// (P3 cursor paths, P4 reportLogFile, P6 recap fields and the config-backed settings).
export interface WorklogDeps {
  claudeDir: string
  cacheDir: string
  home: string
  tmpDirs: string[]
  excludePaths: string[]
  /** Cursor global `state.vscdb` (composerHeaders + bubbles); read-only. */
  cursorStateDb: string
  /** Cursor `ai-code-tracking.db` (ai_code_hashes, conversation_summaries); read-only. */
  cursorTrackingDb: string
  /** `~/.cursor` (agent transcripts live under `<base>/projects`). */
  cursorBaseDir: string
  /** Report log path (Decision 2): the report reader folds it, the status stamp stats it. */
  reportLogFile: string
  /** The recap CLI to use, or null (none installed, or recaps turned off): recaps are then `unavailable`. */
  recapCli: RecapCli | null
  /** `--model` for the claude recap run (config `worklog.recapModel`); haiku when absent. */
  recapModel?: string
  /** Runs the recap CLI (execFile); specs inject a stub, and fixtureDeps defaults to one that throws. */
  recapExec: RecapExec
  /** Neutral working directory of every recap run; its sessions are excluded from the work log. */
  recapCwd: string
  now: () => number
  probe: Probe
  /** How long one request may spend reading not-yet-indexed history (default 3000 ms); a diagnostics seam, see TOKENTRACKER_WORKLOG_BUDGET_MS. */
  inlineBudgetMs?: number
}

function defaultTmpDirs(): string[] {
  const dirs = [tmpdir(), '/tmp', '/private/tmp']
  try {
    dirs.push(realpathSync(tmpdir()))
  } catch (err) {
    // A temp dir whose realpath cannot be resolved (ELOOP, EACCES, ...) only loses its resolved alias: the exclusion
    // check is advisory and must never be the reason a write fails. Non-filesystem errors are still bugs.
    if (!/^E[A-Z0-9]+$/.test((err as NodeJS.ErrnoException).code ?? '')) throw err
  }
  return [...new Set(dirs)]
}

// The cache and config directories come from paths.ts (the only reader of TOKENTRACKER_CACHE_DIR / _CONFIG_DIR).
export { HomeUnavailableError, homeProblem }

/**
 * Decision 2: $TOKENTRACKER_WORKLOG_FILE ?? <config dir>/worklog/events.jsonl. '' when no config dir resolves (empty
 * HOME, no override): only the `log` command's exclude context sees that, and it never reads this path.
 */
function defaultReportLogFile(): string {
  const file = process.env['TOKENTRACKER_WORKLOG_FILE']
  if (file) return file
  const dir = configDirOrNull()
  return dir === null ? '' : join(dir, 'worklog', 'events.jsonl')
}

/** TOKENTRACKER_WORKLOG_BUDGET_MS: a whole number of milliseconds (0 = read nothing inline); anything else is ignored. */
function defaultInlineBudget(): number | undefined {
  const raw = process.env['TOKENTRACKER_WORKLOG_BUDGET_MS']
  return raw !== undefined && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined
}

/** The report log path with no `--store` override. The `tokentracker log` command resolves its store through this, so deps.ts stays the only env reader. */
/** The default report log path cannot be resolved (empty or relative HOME): `log` reports it plainly and exits 1. */
export class StorePathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StorePathError'
  }
}

export function defaultStorePath(): string {
  const file = process.env['TOKENTRACKER_WORKLOG_FILE']
  if (file) return file
  try {
    return join(configDir(), 'worklog', 'events.jsonl')
  } catch (err) {
    // An empty HOME would turn the default into a path relative to the working directory.
    if (err instanceof HomeUnavailableError) {
      throw new StorePathError('cannot locate the report log: the home directory is empty or not an absolute path (set HOME or TOKENTRACKER_WORKLOG_FILE, or pass --store)')
    }
    throw err
  }
}

/** `${CLAUDE_CONFIG_DIR:-~/.claude}/CLAUDE.md`; throws HomeUnavailableError when neither is usable. */
export function defaultClaudeMdPath(): string {
  const dir = process.env['CLAUDE_CONFIG_DIR']
  if (dir) return join(dir, 'CLAUDE.md')
  return join(homeDir('CLAUDE.md'), '.claude', 'CLAUDE.md')
}

/** `~/.cursor/rules`; throws HomeUnavailableError when the home directory is empty. */
export function defaultRulesDirPath(): string {
  return join(homeDir('the Cursor rules directory'), '.cursor', 'rules')
}

/** Where `tokentracker log init` reads and writes by default (flags override both). */
export function defaultAgentSetupPaths(): { claudeMd: string; rulesDir: string } {
  return { claudeMd: defaultClaudeMdPath(), rulesDir: defaultRulesDirPath() }
}

/** The same rules for the default (env-derived) deps: what `tokentracker log` warns against, so it agrees with `serve`. */
export function defaultExcludeContext(): ExcludeContext {
  return excludeContextOf(defaultWorklogDeps())
}

type WorklogConfig = NonNullable<TokentrackerConfig['worklog']>

/** config.json is user-edited: keep only well-typed values. */
function cleanConfig(raw: unknown): WorklogConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const c = raw as Record<string, unknown>
  const out: WorklogConfig = {}
  if (typeof c['recapCli'] === 'string') out.recapCli = c['recapCli'] as NonNullable<WorklogConfig['recapCli']>
  // The model is an argv value of `claude --model`: a leading dash would read as another flag.
  if (typeof c['recapModel'] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(c['recapModel'])) out.recapModel = c['recapModel']
  if (Array.isArray(c['excludePaths'])) out.excludePaths = c['excludePaths'].filter((p): p is string => typeof p === 'string' && p.length > 0)
  return out
}

/**
 * The deps of the default (env-derived) setup. `config` is the work log section of config.json, already read by the
 * caller (loadWorklogDeps), so this stays synchronous for `tokentracker log`, which only needs the path rules.
 */
export function defaultWorklogDeps(config: TokentrackerConfig['worklog'] = {}): WorklogDeps {
  const wl = cleanConfig(config)
  const home = usableHome() ?? ''
  const cursorBaseDir = getCursorAgentBaseDir()
  const inlineBudgetMs = defaultInlineBudget()
  // '' when no cache dir resolves: reachable only from `log`'s exclude context (see loadWorklogDeps for `serve`).
  const cache = cacheDirOrNull() ?? ''
  return {
    claudeDir: getClaudeDir(),
    cacheDir: cache,
    home,
    tmpDirs: defaultTmpDirs(),
    excludePaths: wl.excludePaths ?? [],
    cursorStateDb: getCursorDbPath(),
    cursorTrackingDb: getAttributionDbPath(cursorBaseDir),
    cursorBaseDir,
    reportLogFile: defaultReportLogFile(),
    recapCli: detectRecapCli(wl.recapCli, process.env),
    ...(wl.recapModel !== undefined ? { recapModel: wl.recapModel } : {}),
    recapExec: nodeRecapExec,
    recapCwd: cache === '' ? '' : join(cache, 'worklog-recap-cwd'),
    now: () => Date.now(),
    probe: defaultProbe,
    ...(inlineBudgetMs !== undefined ? { inlineBudgetMs } : {}),
  }
}

/** The deps `serve` uses: config.json read once (editing it takes effect after restarting `serve`). */
export async function loadWorklogDeps(): Promise<WorklogDeps> {
  // Before readConfig: an empty or relative HOME must not create or read ./.config, ./.cache or ./.claude under the
  // working directory, and an invalid override must not become the recap store's relative path.
  homeDir('the work log data')
  cacheDir()
  configDir()
  return defaultWorklogDeps((await readConfig()).worklog)
}
