import { readFile, writeFile, mkdir, rename } from 'fs/promises'
import { join, dirname } from 'path'
import { HomeUnavailableError, homeConfigDir } from './paths.js'
import type { ThemeName } from './dashboard/theme.js'

export type PlanId = 'claude-pro' | 'claude-max' | 'claude-max-5x' | 'cursor-pro' | 'custom' | 'none'
export type PlanProvider = 'claude' | 'codex' | 'cursor' | 'all'

export type Plan = {
  id: PlanId
  monthlyUsd: number
  provider: PlanProvider
  resetDay?: number
  setAt: string
}

export type OptimizeBoundary = { ts: string; settingsPath: string }

export type SessiontraceConfig = {
  currency?: {
    code: string
    symbol?: string
  }
  plan?: Plan
  modelAliases?: Record<string, string>
  theme?: ThemeName
  lastOptimizeBoundary?: OptimizeBoundary
  /** Work log settings; read once per `serve` process, so edits need a restart. */
  worklog?: {
    recapCli?: 'auto' | 'claude' | 'cursor-agent' | 'off'
    recapModel?: string
    excludePaths?: string[]
  }
  /**
   * Craftflow workflow metrics view (absolute paths only; `~` and relative entries are ignored and reported in the view).
   * Read on every request of the view (a small file), and not at all while env TOKENTRACKER_CRAFTFLOW_ROOTS and
   * _EXCLUDE are both set. The section is part of the memo key: an edit takes effect on the next request (it starts a
   * fresh collection, no restart, no stale answer), while an unchanged section reuses the last collection for up to
   * 60 s. The env values take precedence: ROOTS beats `scanRoots`, and a defined EXCLUDE replaces `exclude` entirely.
   */
  /** The update check (`serve`'s Settings tab, `sessiontrace update`). Missing means on. */
  updates?: {
    check?: boolean
  }
  /** Model prices: the list bundled with each release is used offline; `refresh: true` also downloads LiteLLM's list daily. */
  pricing?: {
    refresh?: boolean
  }
  /**
   * Whether the Work Log and Craftflow may look inside project folders (for .git and .craftflow). Missing means off:
   * on macOS each look into Documents, Desktop or Downloads asks for folder access. See project-folders.ts.
   */
  projectFolders?: {
    read?: boolean
  }
  craftflowMetrics?: {
    scanRoots?: string[]
    exclude?: string[]
  }
}

// config.json follows HOME only (SPEC-0028 Decision 2): TOKENTRACKER_CONFIG_DIR does not move it.
function getConfigPath(): string {
  return join(homeConfigDir(), 'config.json')
}

/** The config.json path, or null when the home directory is unusable (then there is no file to read). */
function getConfigPathOrNull(): string | null {
  try {
    return getConfigPath()
  } catch (err) {
    if (err instanceof HomeUnavailableError) return null
    throw err
  }
}

// Shared "reject and default" helper. Every branch of readConfig that
// decides the on-disk config cannot be trusted (unreadable for a
// non-ENOENT reason, malformed JSON, or valid-but-wrong-shaped JSON) routes
// through this single function, so a diagnostic warning can never be
// accidentally forgotten on a future branch — closing the silent-swallow
// pattern class instead of patching it instance-by-instance. The plain
// ENOENT (file does not exist yet) case is the only exception and must NOT
// use this helper: it is expected and stays silent.
function warnAndDefault(configPath: string, reason: string): SessiontraceConfig {
  process.stderr.write(`sessiontrace: warning: ${reason}\n`)
  return {}
}

function describeJsonShape(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

export async function readConfig(configPath?: string): Promise<SessiontraceConfig> {
  // Resolved here, not as a default-parameter expression: an empty HOME must give {} and never a path relative to the cwd.
  const path = configPath ?? getConfigPathOrNull()
  if (path === null) return {}
  return readConfigFile(path)
}

async function readConfigFile(configPath: string): Promise<SessiontraceConfig> {
  let raw: string
  try {
    raw = await readFile(configPath, 'utf-8')
  } catch (err) {
    // ENOENT (file doesn't exist yet) is the expected first-run case — stay
    // silent. Any other error (EACCES, EISDIR, corruption at the OS level)
    // is genuinely unexpected: warn so a subsequent read-modify-write (e.g.
    // recordOptimizeBoundary) doesn't silently clobber the user's real
    // settings by writing a fresh {} over an inaccessible/corrupt file.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {}
    }
    return warnAndDefault(configPath, `could not read config at ${configPath}: ${(err as Error).message}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    // Unlike ENOENT above, malformed JSON is never an expected/benign case —
    // always warn, so a subsequent read-modify-write (e.g.
    // recordOptimizeBoundary) doesn't silently clobber the user's real
    // settings by writing a fresh {} over a corrupted file.
    return warnAndDefault(
      configPath,
      `config at ${configPath} contains invalid JSON, ignoring: ${(err as Error).message}`,
    )
  }

  // Valid JSON that isn't a plain object (null, a bare string/number, an
  // array) would otherwise pass through untouched and blow up later at
  // property access (e.g. `config.lastOptimizeBoundary`) — treat it the
  // same as a parse failure, and warn: a subsequent read-modify-write (e.g.
  // recordOptimizeBoundary) would otherwise silently overwrite the
  // wrong-shaped file with a fresh {} and no diagnostic.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return warnAndDefault(
      configPath,
      `config at ${configPath} is not a valid config object (found ${describeJsonShape(parsed)}), ignoring`,
    )
  }
  return parsed as SessiontraceConfig
}

export async function saveConfig(config: SessiontraceConfig, configPath: string = getConfigPath()): Promise<void> {
  // The default parameter throws HomeUnavailableError for an empty HOME: nothing is written.
  await mkdir(dirname(configPath), { recursive: true })
  const tmpPath = `${configPath}.tmp`
  await writeFile(tmpPath, JSON.stringify(config, null, 2) + '\n', 'utf-8')
  await rename(tmpPath, configPath)
}

export async function readOptimizeBoundary(configPath?: string): Promise<OptimizeBoundary | undefined> {
  const config = await readConfig(configPath)
  return config.lastOptimizeBoundary
}

export async function recordOptimizeBoundary(ts: string, settingsPath: string, configPath?: string): Promise<void> {
  const config = await readConfig(configPath)
  config.lastOptimizeBoundary = { ts, settingsPath }
  await saveConfig(config, configPath)
}

export async function readPlan(): Promise<Plan | undefined> {
  const config = await readConfig()
  return config.plan
}

export async function savePlan(plan: Plan): Promise<void> {
  const config = await readConfig()
  config.plan = plan
  await saveConfig(config)
}

export async function clearPlan(): Promise<void> {
  const config = await readConfig()
  delete config.plan
  await saveConfig(config)
}

export function getConfigFilePath(): string {
  return getConfigPath()
}
