import { homedir } from 'node:os'
import { existsSync, lstatSync, renameSync, symlinkSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { envValue, type EnvSuffix } from './env-names.js'

// The one module that resolves sessiontrace's cache and config directories: the only reader of
// SESSIONTRACE_CACHE_DIR / SESSIONTRACE_CONFIG_DIR (and their TOKENTRACKER_ names) and, for those directories, the only
// caller of os.homedir(). It imports only node builtins so models, currency and the Cursor cache can use it without
// loading a provider.
//
// The folders were named after tokentracker, the old name. `migrateLegacyDirs` moves them once to the sessiontrace
// names and leaves a link at the old path, so an older engine (a Mac app not yet updated) keeps finding them. Until that
// has happened (a failed move, or a process that never ran it) the getters fall back to the old folder.

/** HOME is empty or relative: every path built from it would depend on the working directory. */
export class HomeUnavailableError extends Error {
  constructor(what: string) {
    super(`the home directory is empty or not an absolute path, so ${what} cannot be located (set HOME, or pass the path explicitly)`)
    this.name = 'HomeUnavailableError'
  }
}

/** SESSIONTRACE_CACHE_DIR / SESSIONTRACE_CONFIG_DIR is neither absolute nor `~`-relative. */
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
export function homeDir(what = 'sessiontrace data'): string {
  const home = usableHome()
  if (home === null) throw new HomeUnavailableError(what)
  return home
}

/**
 * A message when the home directory is unusable, else undefined. The one place that decides "no home". This is the CLI's
 * wording, so it has no "pass the path explicitly" hint (the CLI has no such option; the library error keeps it).
 */
export function homeProblem(): string | undefined {
  return usableHome() === null ? 'the home directory is empty or not an absolute path, so sessiontrace data cannot be located (set HOME)' : undefined
}

/** The override in `suffix`: null when unset or blank, `~`/`~/x` expanded against HOME, absolute paths normalised, anything else throws. */
function overrideDir(suffix: Extract<EnvSuffix, 'CACHE_DIR' | 'CONFIG_DIR'>): string | null {
  const found = envValue(suffix)
  if (!found) return null
  const { name, value: raw } = found
  if (raw.trim() === '') return null
  if (raw === '~' || raw.startsWith('~/')) return resolve(join(homeDir(name), raw.slice(1)))
  if (isAbsolute(raw)) return resolve(raw)
  throw new PathEnvError(name, raw)
}

export const APP_DIR = 'sessiontrace'
export const LEGACY_APP_DIR = 'tokentracker'

/** `~/<kind>/sessiontrace`, or the old `~/<kind>/tokentracker` while only that one exists (not migrated yet). */
function defaultDir(kind: '.cache' | '.config', what: string): string {
  const home = homeDir(what)
  const current = join(home, kind, APP_DIR)
  const legacy = join(home, kind, LEGACY_APP_DIR)
  return !existsSync(current) && existsSync(legacy) ? legacy : current
}

/** Where caches live: the override, else `~/.cache/sessiontrace`. */
export function cacheDir(): string {
  return overrideDir('CACHE_DIR') ?? defaultDir('.cache', 'sessiontrace caches')
}

/** Where per-user state lives: the override, else `~/.config/sessiontrace`. */
export function configDir(): string {
  return overrideDir('CONFIG_DIR') ?? defaultDir('.config', 'sessiontrace settings')
}

/** `~/.config/sessiontrace`, ignoring SESSIONTRACE_CONFIG_DIR (config.json follows HOME only, SPEC-0028 Decision 2). */
export function homeConfigDir(): string {
  return defaultDir('.config', 'sessiontrace settings')
}

export type LegacyMove = { from: string; to: string; result: 'moved' | 'both-exist' | 'failed'; error?: string }

/**
 * Move `~/.cache/tokentracker` and `~/.config/tokentracker` to the sessiontrace names, once, and leave a link at each
 * old path. Only a real old folder with no new one is moved; anything else (already moved, a link, both present,
 * no home) is left alone. Never throws: a failed move keeps the old folder in use (see defaultDir).
 */
export function migrateLegacyDirs(): LegacyMove[] {
  const home = usableHome()
  if (home === null) return []
  const out: LegacyMove[] = []
  for (const kind of ['.cache', '.config'] as const) {
    const from = join(home, kind, LEGACY_APP_DIR)
    const to = join(home, kind, APP_DIR)
    let st
    try { st = lstatSync(from) } catch { continue }
    if (!st.isDirectory()) continue // a link (already moved) or a stray file
    if (existsSync(to)) { out.push({ from, to, result: 'both-exist' }); continue }
    try {
      renameSync(from, to)
    } catch (err) {
      // Another process moved it first: fine. Anything else: keep using the old folder.
      if (!existsSync(from) && existsSync(to)) continue
      out.push({ from, to, result: 'failed', error: (err as Error).message })
      continue
    }
    try {
      symlinkSync(to, from, process.platform === 'win32' ? 'junction' : 'dir')
    } catch { /* an older process recreated the old folder meanwhile; both stay, the new one wins */ }
    out.push({ from, to, result: 'moved' })
  }
  return out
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

/** The first problem with the environment sessiontrace paths depend on (HOME first, then an invalid override), else undefined. */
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
export function resolveDataDirs(): { cacheDir: string; configDir: string; homeConfigDir: string } {
  return { cacheDir: cacheDir(), configDir: configDir(), homeConfigDir: homeConfigDir() }
}
