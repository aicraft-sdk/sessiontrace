import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

// The one module that resolves tokentracker-owned cache and config directories: the only reader of
// TOKENTRACKER_CACHE_DIR / TOKENTRACKER_CONFIG_DIR and, for those directories, the only caller of os.homedir().
// It imports only node builtins so models, currency and the Cursor cache can use it without loading a provider.

/** HOME is empty or relative: every path built from it would depend on the working directory. */
export class HomeUnavailableError extends Error {
  constructor(what: string) {
    super(`the home directory is empty or not an absolute path, so ${what} cannot be located (set HOME, or pass the path explicitly)`)
    this.name = 'HomeUnavailableError'
  }
}

/** TOKENTRACKER_CACHE_DIR / TOKENTRACKER_CONFIG_DIR is neither absolute nor `~`-relative. */
export class PathEnvError extends Error {
  constructor(name: string, value: string) {
    super(`${name} must be an absolute path or start with ~/ (got "${value}")`)
    this.name = 'PathEnvError'
  }
}

/** `os.homedir()` when it is a non-empty absolute path, else null. */
export function usableHome(): string | null {
  const home = homedir()
  return home !== '' && isAbsolute(home) ? home : null
}

/** The usable home directory; throws HomeUnavailableError (naming `what`) otherwise. */
export function homeDir(what = 'tokentracker data'): string {
  const home = usableHome()
  if (home === null) throw new HomeUnavailableError(what)
  return home
}

/**
 * A message when the home directory is unusable, else undefined. The one place that decides "no home". This is the CLI's
 * wording, so it has no "pass the path explicitly" hint (the CLI has no such option; the library error keeps it).
 */
export function homeProblem(): string | undefined {
  return usableHome() === null ? 'the home directory is empty or not an absolute path, so tokentracker data cannot be located (set HOME)' : undefined
}

/** The override in `name`: null when unset or blank, `~`/`~/x` expanded against HOME, absolute paths normalised, anything else throws. */
function overrideDir(name: 'TOKENTRACKER_CACHE_DIR' | 'TOKENTRACKER_CONFIG_DIR'): string | null {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return null
  if (raw === '~' || raw.startsWith('~/')) return resolve(join(homeDir(name), raw.slice(1)))
  if (isAbsolute(raw)) return resolve(raw)
  throw new PathEnvError(name, raw)
}

/** Where tokentracker caches live: the override, else `~/.cache/tokentracker`. */
export function cacheDir(): string {
  return overrideDir('TOKENTRACKER_CACHE_DIR') ?? join(homeDir('tokentracker caches'), '.cache', 'tokentracker')
}

/** Where tokentracker per-user state lives: the override, else `~/.config/tokentracker`. */
export function configDir(): string {
  return overrideDir('TOKENTRACKER_CONFIG_DIR') ?? join(homeDir('tokentracker settings'), '.config', 'tokentracker')
}

/** `~/.config/tokentracker`, ignoring TOKENTRACKER_CONFIG_DIR (config.json follows HOME only, SPEC-0028 Decision 2). */
export function homeConfigDir(): string {
  return join(homeDir('tokentracker settings'), '.config', 'tokentracker')
}

function orNull(resolveDir: () => string): string | null {
  try {
    return resolveDir()
  } catch (err) {
    if (err instanceof HomeUnavailableError || err instanceof PathEnvError) return null
    throw err
  }
}

/** `cacheDir()`, or null when it cannot be resolved: callers treat that as "no cache". */
export function cacheDirOrNull(): string | null {
  return orNull(cacheDir)
}

/** `configDir()`, or null when it cannot be resolved: callers treat that as "no file". */
export function configDirOrNull(): string | null {
  return orNull(configDir)
}

/** The first problem with the environment tokentracker paths depend on (HOME first, then an invalid override), else undefined. */
export function pathProblem(): string | undefined {
  const home = homeProblem()
  if (home !== undefined) return home
  for (const resolveDir of [cacheDir, configDir]) {
    try {
      resolveDir()
    } catch (err) {
      if (err instanceof HomeUnavailableError || err instanceof PathEnvError) return err.message
      throw err
    }
  }
  return undefined
}

/** Every resolved directory at once, for callers that need more than one (throws like the single getters). */
export function resolveTokentrackerDirs(): { cacheDir: string; configDir: string; homeConfigDir: string } {
  return { cacheDir: cacheDir(), configDir: configDir(), homeConfigDir: homeConfigDir() }
}
