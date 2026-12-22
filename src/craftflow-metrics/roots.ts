// Which directories the Craftflow view scans and which it skips. Pure: the environment values and the config
// section arrive as parameters (craftflow-metrics/deps.ts is the only reader of process.env and config.json), so
// specs never touch a real config file.
//
// Roots, first match wins:  env TOKENTRACKER_CRAFTFLOW_ROOTS (colon-separated absolute paths)
//                           -> config craftflowMetrics.scanRoots
//                           -> work log projects of the last 90 days that hold .craftflow/state/workflows
//                              (each walked at depth 0), plus the git worktrees of those projects.
// Excludes: env TOKENTRACKER_CRAFTFLOW_EXCLUDE, when DEFINED (even empty = "exclude nothing"), REPLACES config
//           craftflowMetrics.exclude entirely; never merged. Applies to every roots source.
// Entries that cannot be used (relative, "~", not a string, a value that is not an array) are not silently dropped:
// each comes back in `ignoredEntries` with the reason, and the UI shows them.
import { readFile, readdir, stat } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { buildExcludes, caseFold, defaultStatId, isExcludedPath, probeCaseInsensitive, type StatId } from './excludes.js'

/** The craftflowMetrics section of config.json as written: nothing is assumed about its shape. */
export type CraftflowConfigSection = unknown

export interface CraftflowEnvInputs {
  /** TOKENTRACKER_CRAFTFLOW_ROOTS */
  roots?: string
  /** TOKENTRACKER_CRAFTFLOW_EXCLUDE (undefined = not set; '' = set to empty) */
  exclude?: string
}

export interface IgnoredEntry {
  source: 'env-roots' | 'env-exclude' | 'config-roots' | 'config-exclude' | 'config'
  /** The offending value, cut to 200 characters. */
  entry: string
  reason: string
}

export interface ResolvedRoots {
  roots: string[]
  /** Set only for discovered roots (0): they are project directories, not trees to search. */
  maxDepth?: number
  exclude: string[]
  source: 'env' | 'config' | 'discovered'
  excludeSource: 'env' | 'config' | 'none'
  /** Configured (env or config) roots that do not exist. */
  missingRoots: string[]
  ignoredEntries: IgnoredEntry[]
  /** Exclude entries that dropped a discovered root (the collector never sees that root, so it cannot mark them matched). */
  matchedExcludes: string[]
}

export interface ResolveOptions {
  /** File identity lookup for the exclude check (specs inject one). */
  statId?: StatId
  /** Case-insensitive volume? Probed per root when absent. */
  caseInsensitive?: boolean
}

const DISCOVERY_DAYS = 90
const MAX_DISCOVERED = 500
const MAX_ENTRY_CHARS = 200

const cut = (s: string): string => (s.length > MAX_ENTRY_CHARS ? s.slice(0, MAX_ENTRY_CHARS) : s)

function show(value: unknown): string {
  try {
    return cut(JSON.stringify(value) ?? String(value))
  } catch {
    return cut(String(value))
  }
}

// One stderr warning per distinct unusable entry per process: the view asks for the roots on every collection, and
// the same line every minute would only be noise. The payload (ignoredEntries) still lists it every time.
const warned = new Set<string>()

/** Test-only: forget which entries were already warned about. */
export function resetIgnoredWarningsForTest(): void {
  warned.clear()
}

const relativeReason = (e: string): string => (e === '~' || e.startsWith('~/') ? 'not an absolute path (~ is not expanded)' : 'not an absolute path')

/** Resolves the usable absolute entries; every other entry is recorded in `ignored` (and warned about on stderr). */
function normalizeList(entries: unknown[], source: IgnoredEntry['source'], what: string, ignored: IgnoredEntry[]): string[] {
  const out: string[] = []
  for (const raw of entries) {
    if (typeof raw !== 'string') {
      ignored.push({ source, entry: show(raw), reason: 'not a string' })
      continue
    }
    const e = raw.trim()
    if (!e) continue
    if (!isAbsolute(e)) {
      ignored.push({ source, entry: cut(e), reason: relativeReason(e) })
      const key = `${what}\0${e}`
      if (!warned.has(key)) {
        warned.add(key)
        process.stderr.write(`sessiontrace: warning: ignoring non-absolute craftflow ${what} entry: ${cut(e)}\n`)
      }
      continue
    }
    out.push(resolve(e))
  }
  return out
}

/** Splits a colon-separated list of absolute paths: trims, drops empty and relative entries (one stderr line each), resolves the rest. */
export function parsePathListEnv(value: string | undefined, what = 'exclude'): string[] {
  if (value === undefined) return []
  return normalizeList(value.split(delimiter), what === 'exclude' ? 'env-exclude' : 'env-roots', what, [])
}

const unique = (xs: string[]): string[] => [...new Set(xs)]

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException).code !== 'string') throw err
    return false
  }
}

const MAX_WORKTREES_PER_PROJECT = 50

/**
 * Checked-out worktrees of a project whose `.git` is a directory, read from `.git/worktrees/<name>/gitdir` (each holds the
 * path of the worktree's own `.git` file). The Work Log folds worktrees into their main repository, so a `.craftflow`
 * folder that lives in a worktree would otherwise never be found. Only those small pointer files are read.
 */
async function worktreeDirs(project: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(join(project, '.git', 'worktrees'))
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException).code !== 'string') throw err
    return []
  }
  const out: string[] = []
  for (const name of names.sort().slice(0, MAX_WORKTREES_PER_PROJECT)) {
    try {
      const pointer = (await readFile(join(project, '.git', 'worktrees', name, 'gitdir'), 'utf8')).trim()
      if (isAbsolute(pointer)) out.push(dirname(resolve(pointer)))
    } catch (err) {
      if (typeof (err as NodeJS.ErrnoException).code !== 'string') throw err
    }
  }
  return out
}

/** A config list: absent = undefined; present but not an array = recorded and treated as absent. */
function configList(section: Record<string, unknown> | null, key: 'scanRoots' | 'exclude', source: IgnoredEntry['source'], ignored: IgnoredEntry[]): unknown[] | undefined {
  const v = section?.[key]
  if (v === undefined) return undefined
  if (Array.isArray(v)) return v
  ignored.push({ source, entry: show(v), reason: 'not an array' })
  return undefined
}

export async function resolveCraftflowRoots(
  config: CraftflowConfigSection,
  env: CraftflowEnvInputs,
  /** Work log project keys of the last `days` days; called only when neither env nor config names roots. A rejection is not caught here. */
  discoveredProjectKeys: (days: number) => Promise<string[]>,
  opts: ResolveOptions = {},
): Promise<ResolvedRoots> {
  const ignoredEntries: IgnoredEntry[] = []
  let section: Record<string, unknown> | null = null
  if (config !== undefined && config !== null) {
    if (typeof config === 'object' && !Array.isArray(config)) section = config as Record<string, unknown>
    else ignoredEntries.push({ source: 'config', entry: show(config), reason: 'craftflowMetrics is not an object' })
  }

  let exclude: string[] = []
  let excludeSource: ResolvedRoots['excludeSource'] = 'none'
  const cfgExclude = configList(section, 'exclude', 'config-exclude', ignoredEntries)
  if (env.exclude !== undefined) {
    exclude = unique(normalizeList(env.exclude.split(delimiter), 'env-exclude', 'exclude', ignoredEntries))
    excludeSource = 'env'
  } else if (cfgExclude) {
    exclude = unique(normalizeList(cfgExclude, 'config-exclude', 'exclude', ignoredEntries))
    excludeSource = 'config'
  }

  const cfgRootsRaw = configList(section, 'scanRoots', 'config-roots', ignoredEntries)
  const envRoots = env.roots !== undefined && env.roots.trim() !== '' ? unique(normalizeList(env.roots.split(delimiter), 'env-roots', 'scan root', ignoredEntries)) : []
  const cfgRoots = cfgRootsRaw && envRoots.length === 0 ? unique(normalizeList(cfgRootsRaw, 'config-roots', 'scan root', ignoredEntries)) : []
  const named = envRoots.length > 0 ? { roots: envRoots, source: 'env' as const } : cfgRoots.length > 0 ? { roots: cfgRoots, source: 'config' as const } : null
  if (named) {
    const missingRoots: string[] = []
    for (const r of named.roots) if (!(await exists(r))) missingRoots.push(r)
    // Roots the user named are echoed as typed, even an excluded one: the walk skips it.
    return { roots: named.roots, exclude, source: named.source, excludeSource, missingRoots, ignoredEntries, matchedExcludes: [] }
  }

  const keys = await discoveredProjectKeys(DISCOVERY_DAYS)
  // A discovered project that an exclude covers (by path, real path, case, or file identity, or because it lies
  // inside an excluded folder) is dropped here, so it is never listed in the payload, counted or walked.
  const statId = opts.statId ?? defaultStatId
  const entries = exclude.length > 0 ? await buildExcludes(exclude, statId) : []
  const candidates: string[] = []
  for (const key of unique(keys.filter((k) => typeof k === 'string' && isAbsolute(k)).map((k) => resolve(k)))) {
    candidates.push(key, ...(await worktreeDirs(key)))
  }
  const roots: string[] = []
  for (const key of unique(candidates)) {
    if (roots.length >= MAX_DISCOVERED) break
    if (!(await exists(join(key, '.craftflow', 'state', 'workflows')))) continue
    if (entries.length > 0) {
      const fold = caseFold(opts.caseInsensitive ?? (await probeCaseInsensitive(key)))
      if (await isExcludedPath(entries, key, fold, statId)) continue
    }
    roots.push(key)
  }
  const matchedExcludes = entries.filter((e) => e.matched).map((e) => e.given)
  return { roots, maxDepth: 0, exclude, source: 'discovered', excludeSource, missingRoots: [], ignoredEntries, matchedExcludes }
}
