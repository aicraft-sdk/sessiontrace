// Exclude matching for the collector and for root discovery. The old collector matched exact lexical paths only, so
// the same folder spelled differently slipped through: letter case on a case-insensitive volume, /var vs
// /private/var, a symlink path, the macOS firmlink spelling (/System/Volumes/Data/Users/... for /Users/...). An
// exclude entry therefore matches a directory when ANY of these hold: the lexical paths are equal, the real paths
// are equal, either path lies inside the entry's (lexical or real) path (compared case-folded where the volume
// ignores case), or the directory IS the entry by file identity (dev + inode of both, the one check no spelling can
// get around). Entries that do not exist on disk stay lexical. Which entries matched nothing is kept, so the
// payload can name them.
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'

export interface FileId {
  dev: number
  ino: number
}

/** Identity (dev, ino) of a path, or null when it is not there or the file system has no usable inode (ino 0). */
export type StatId = (path: string) => Promise<FileId | null>

export interface ExcludeEntry {
  /** The entry as given (resolved to an absolute path). */
  given: string
  /** realpath(given) when it exists, else `given`. */
  real: string
  /** Identity of the entry when it exists on disk. */
  id: FileId | null
  matched: boolean
}

export type Fold = (path: string) => string

export const caseFold = (insensitive: boolean): Fold => (insensitive ? (p) => p.toLowerCase() : (p) => p)

export function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

const isSystemError = (err: unknown): boolean => typeof (err as NodeJS.ErrnoException | undefined)?.code === 'string'

export const defaultStatId: StatId = async (path) => {
  try {
    const s = await stat(path)
    return s.ino > 0 ? { dev: s.dev, ino: s.ino } : null
  } catch (err) {
    if (!isSystemError(err)) throw err
    return null
  }
}

const sameId = (a: FileId, b: FileId): boolean => a.dev === b.dev && a.ino === b.ino

export async function buildExcludes(paths: string[], statId: StatId = defaultStatId): Promise<ExcludeEntry[]> {
  const out: ExcludeEntry[] = []
  for (const given of new Set(paths.map((p) => resolve(p)))) {
    let real = given
    try {
      real = await realpath(given)
    } catch (err) {
      if (!isSystemError(err)) throw err // not on disk: the entry stays lexical
    }
    out.push({ given, real, id: await statId(real), matched: false })
  }
  return out
}

/** The first entry that excludes the directory (lexical path `lexical`, real path `real`), marked as matched. */
export function matchExclude(entries: ExcludeEntry[], lexical: string, real: string, fold: Fold): ExcludeEntry | null {
  const l = fold(lexical)
  const r = fold(real)
  for (const e of entries) {
    const g = fold(e.given)
    const er = fold(e.real)
    if (l === g || r === er || isInside(l, g) || isInside(r, er)) {
      e.matched = true
      return e
    }
  }
  return null
}

/** The entry whose identity is `id`, marked as matched. */
export function matchExcludeId(entries: ExcludeEntry[], id: FileId): ExcludeEntry | null {
  for (const e of entries) {
    if (e.id && sameId(e.id, id)) {
      e.matched = true
      return e
    }
  }
  return null
}

export const hasIdentities = (entries: ExcludeEntry[]): boolean => entries.some((e) => e.id !== null)

/**
 * Is this path excluded, or inside an excluded folder? Lexical, real and case-folded rules first; then the identity
 * of the path and of every ancestor of its real path (a short walk up), so a project reached through any spelling,
 * or sitting below an excluded folder, is caught.
 */
export async function isExcludedPath(entries: ExcludeEntry[], lexical: string, fold: Fold, statId: StatId = defaultStatId): Promise<boolean> {
  let real = lexical
  try {
    real = await realpath(lexical)
  } catch (err) {
    if (!isSystemError(err)) throw err
  }
  if (matchExclude(entries, lexical, real, fold)) return true
  if (!hasIdentities(entries)) return false
  for (let p = real; ; p = dirname(p)) {
    const id = await statId(p)
    if (id && matchExcludeId(entries, id)) return true
    if (dirname(p) === p) return false
  }
}

/** Does the volume holding `dir` ignore letter case? Asks it once: stat the name with every letter's case flipped. */
export async function probeCaseInsensitive(dir: string): Promise<boolean> {
  const name = basename(dir)
  const flipped = [...name].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('')
  if (flipped === name) return false
  try {
    const [a, b] = await Promise.all([stat(dir), stat(join(dirname(dir), flipped))])
    return a.ino === b.ino && a.dev === b.dev
  } catch (err) {
    if (!isSystemError(err)) throw err
    return false
  }
}
