// sessiontrace's environment variables. Each is read as SESSIONTRACE_<NAME>, or else by its old name,
// TOKENTRACKER_<NAME>, so a setup from before the rename keeps working. The new name wins when both are set.
// Imports nothing, so any module can use it.

export type EnvSuffix =
  | 'CACHE_DIR'
  | 'CONFIG_DIR'
  | 'TIMELINE_DIR'
  | 'INDEX_DB'
  | 'WORKLOG_FILE'
  | 'WORKLOG_BUDGET_MS'
  | 'RECAP_CLI'
  | 'LOG_SOURCE'
  | 'CRAFTFLOW_ROOTS'
  | 'CRAFTFLOW_EXCLUDE'
  | 'VERBOSE'
  | 'PROXY_UPSTREAM'
  | 'NO_UPDATE_CHECK'
  | 'PRICING_REFRESH'
  | 'READ_PROJECT_FOLDERS'

export const ENV_PREFIX = 'SESSIONTRACE_'
export const LEGACY_ENV_PREFIX = 'TOKENTRACKER_'

type Env = Record<string, string | undefined>

/**
 * The variable that is set (new name first) and its value, or undefined when neither is set. An empty or blank value
 * counts as unset when the other name has a real one, so `SESSIONTRACE_X=` never hides a `TOKENTRACKER_X` override.
 */
export function envValue(suffix: EnvSuffix, env: Env = process.env): { name: string; value: string } | undefined {
  let blank: { name: string; value: string } | undefined
  for (const name of [ENV_PREFIX + suffix, LEGACY_ENV_PREFIX + suffix]) {
    const value = env[name]
    if (value === undefined) continue
    if (value.trim() !== '') return { name, value }
    blank ??= { name, value }
  }
  return blank
}

/** The value of SESSIONTRACE_<suffix>, else TOKENTRACKER_<suffix>, else undefined. */
export function readEnv(suffix: EnvSuffix, env: Env = process.env): string | undefined {
  return envValue(suffix, env)?.value
}
