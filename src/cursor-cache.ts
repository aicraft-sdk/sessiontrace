import { readFile, writeFile, mkdir, rename, rm, stat, lstat, readdir, realpath } from 'fs/promises'
import { dirname, join } from 'path'

import { cacheDirOrNull } from './paths.js'
import type { ParsedProviderCall } from './providers/types.js'

// 4: one file holds several (db, window) entries, each stamped with a stat-only fingerprint of the main file AND its
// -wal (Cursor's rows live in the WAL until a checkpoint). 3 was keyed by the main file only: WAL-only usage stayed
// invisible and an empty result stayed cached until the next checkpoint.
const CACHE_VERSION = 4
/** Windows kept per file: a month and a half-year view of one database, plus slack for custom ranges. */
const MAX_ENTRIES = 8
/**
 * A file past this many BYTES (UTF-8, not UTF-16 units: CJK text would otherwise reach about three times the cap) drops
 * its oldest entries; one entry alone may be larger and is never dropped. 128 MiB, not 32: the windows the UI alternates
 * between ("all" is the 6-month entry, the other four periods share the 35-day entry) live in ONE file, and when their
 * sum exceeded the cap every write dropped the OTHER window, so a heavy user (24 000 calls per 6 months is about 35 MB)
 * re-parsed on every switch although nothing had changed. At 128 MiB both windows fit side by side up to roughly 90 000
 * calls per 6 months; beyond that the cache still works but alternating periods re-parses (documented). Eviction is by
 * savedAt: recording use would mean rewriting the file on a hit, which PP-C4 forbids.
 * The whole file is read and parsed on the main thread at every lookup and rewritten at every write (measured: 81 ms to
 * read and parse 30 MB, 272 ms for 94 MB; write 109 and 417 ms); moving that to a worker is out of scope.
 */
export const CURSOR_CACHE_MAX_BYTES = 128 * 1024 * 1024
let maxBytes = CURSOR_CACHE_MAX_BYTES

/** Test seam: a smaller (or, with null, the default) byte cap, so cap specs need not write 128 MiB. */
export function setCursorCacheMaxBytesForTesting(bytes: number | null): void {
  maxBytes = bytes ?? CURSOR_CACHE_MAX_BYTES
}

/**
 * What a stat can say about a database without opening it (the open would contend with Cursor's lock): size, mtime,
 * ctime, inode and device of the main file and (null when there is none) of its -wal. mtime and size alone miss a
 * same-size rewrite inside one timestamp tick (a 1 s grain on some filesystems: a recycled WAL, a row deleted in a
 * DELETE-journal database) and a replace-with-copy that preserves size and mtime; ctime cannot be set back by utimes or
 * restore tools, and a replaced file has a new inode.
 */
export type DbFingerprint = {
  mainMtimeMs: number
  mainSize: number
  mainCtimeMs: number
  mainIno: number
  mainDev: number
  walMtimeMs: number | null
  walSize: number | null
  walCtimeMs: number | null
  walIno: number | null
  walDev: number | null
}

/** Every field takes part in the comparison (specs flip each one on its own). */
const FP_FIELDS: ReadonlyArray<keyof DbFingerprint> = [
  'mainMtimeMs', 'mainSize', 'mainCtimeMs', 'mainIno', 'mainDev', 'walMtimeMs', 'walSize', 'walCtimeMs', 'walIno', 'walDev',
]

type CacheEntry = { dbPath: string; timeFloor: string; fp: DbFingerprint; savedAt: number; calls: ParsedProviderCall[] }

const CACHE_FILE = 'cursor-results.json'
/** A temp file left by a crash between the write and the rename: exactly `<file>.<pid>.<random>.tmp`. */
const STALE_TMP = /^cursor-results\.json\.\d+\.[a-z0-9]+\.tmp$/
const TMP_MAX_AGE_MS = 3_600_000
const LOG_EVERY_MS = 60_000

/** The cache file, or null when no cache directory resolves (empty HOME and no override): a miss, never a write. */
function getCachePath(cacheDir?: string): string | null {
  const dir = cacheDir ?? cacheDirOrNull()
  return dir === null ? null : join(dir, CACHE_FILE)
}

// A cache problem is never fatal (it is only a miss) but it must be visible: one line per kind per minute, with
// the error code and never a path.
const lastLogged = new Map<string, number>()

function logProblem(kind: 'read' | 'write' | 'sweep', err: unknown): void {
  const now = Date.now()
  const last = lastLogged.get(kind)
  if (last !== undefined && now - last < LOG_EVERY_MS) return
  lastLogged.set(kind, now)
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const why = typeof err === 'string' ? err : typeof code === 'string' ? code : err instanceof SyntaxError ? 'invalid JSON' : err instanceof Error ? err.name : 'unknown error'
  process.stderr.write(`tokentracker: Cursor cache ${kind} failed (${why})${kind === 'sweep' ? '' : '; it is treated as a miss'}\n`)
}

/** Test seam: forgets when each problem kind was last logged. */
export function resetCacheLogLimitForTesting(): void {
  lastLogged.clear()
}

/**
 * Removes temp files older than an hour that a crash left next to the cache file. Best effort: only the exact
 * `cursor-results.json.<pid>.<random>.tmp` pattern, regular files only (lstat: a symlink is never followed or removed),
 * and any failure is logged once a minute and otherwise ignored.
 */
async function sweepStaleTmp(dir: string): Promise<void> {
  try {
    const cutoff = Date.now() - TMP_MAX_AGE_MS
    for (const name of await readdir(dir)) {
      if (!STALE_TMP.test(name)) continue
      const path = join(dir, name)
      try {
        const s = await lstat(path)
        if (s.isFile() && s.mtimeMs < cutoff) await rm(path, { force: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err // another process removed it first: fine
      }
    }
  } catch (err) {
    logProblem('sweep', err)
  }
}

/**
 * Stat of the main file and of its -wal, both through the real path (SQLite names the WAL after the resolved file, so
 * a symlinked path would otherwise stat a -wal that does not exist). Null when the main stat fails or the -wal stat
 * fails for any reason other than ENOENT (no WAL is a valid state: wal fields null).
 */
export async function dbFingerprint(dbPath: string): Promise<DbFingerprint | null> {
  let real: string
  let main: Awaited<ReturnType<typeof stat>>
  try {
    real = await realpath(dbPath)
    main = await stat(real)
  } catch {
    return null
  }
  const mainFields = { mainMtimeMs: main.mtimeMs, mainSize: main.size, mainCtimeMs: main.ctimeMs, mainIno: main.ino, mainDev: main.dev }
  try {
    const wal = await stat(`${real}-wal`)
    // A zero-size -wal holds no frames: it is the same state as no -wal (a closed Cursor's database that a read-only
    // open touched leaves one behind, and its inode and timestamps must not make the entry look stale).
    if (wal.size === 0) return { ...mainFields, walMtimeMs: null, walSize: null, walCtimeMs: null, walIno: null, walDev: null }
    return { ...mainFields, walMtimeMs: wal.mtimeMs, walSize: wal.size, walCtimeMs: wal.ctimeMs, walIno: wal.ino, walDev: wal.dev }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
    return { ...mainFields, walMtimeMs: null, walSize: null, walCtimeMs: null, walIno: null, walDev: null }
  }
}

const sameFingerprint = (a: DbFingerprint, b: DbFingerprint): boolean => FP_FIELDS.every((k) => a[k] === b[k])

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

/** A cached entry must be a complete call: anything else means a torn, old or foreign file. */
function isWellFormedCall(v: unknown): v is ParsedProviderCall {
  if (typeof v !== 'object' || v === null) return false
  const c = v as Record<string, unknown>
  const numbers = ['inputTokens', 'outputTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens', 'cachedInputTokens', 'reasoningTokens', 'webSearchRequests', 'costUSD']
  const strings = ['provider', 'model', 'timestamp', 'deduplicationKey', 'userMessage', 'sessionId']
  return (
    numbers.every((k) => typeof c[k] === 'number' && Number.isFinite(c[k])) &&
    strings.every((k) => typeof c[k] === 'string') &&
    isStrings(c['tools']) &&
    isStrings(c['bashCommands']) &&
    (c['speed'] === 'standard' || c['speed'] === 'fast')
  )
}

const isNumberOrNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v))

function isWellFormedFingerprint(v: unknown): v is DbFingerprint {
  if (typeof v !== 'object' || v === null) return false
  const f = v as Record<string, unknown>
  return FP_FIELDS.every((k) => (k.startsWith('main') ? typeof f[k] === 'number' && Number.isFinite(f[k]) : isNumberOrNull(f[k])))
}

/** An entry written before ctime / inode / device joined the fingerprint: a clean miss, not a malformed file. */
function isPreCtimeEntry(v: unknown): boolean {
  const fp = (v as { fp?: unknown } | null)?.fp
  return typeof fp === 'object' && fp !== null && typeof (fp as Record<string, unknown>)['mainSize'] === 'number' && !('mainIno' in fp)
}

function isWellFormedEntry(v: unknown): v is CacheEntry {
  if (typeof v !== 'object' || v === null) return false
  const e = v as Record<string, unknown>
  return (
    typeof e['dbPath'] === 'string' &&
    typeof e['timeFloor'] === 'string' &&
    typeof e['savedAt'] === 'number' && Number.isFinite(e['savedAt']) &&
    isWellFormedFingerprint(e['fp']) &&
    Array.isArray(e['calls']) &&
    e['calls'].every(isWellFormedCall)
  )
}

/** The well-formed v4 entries of a parsed file and how many entries were dropped as malformed. */
function entriesOf(file: unknown): { entries: CacheEntry[]; dropped: number } {
  if (typeof file !== 'object' || file === null) return { entries: [], dropped: 0 }
  const f = file as Record<string, unknown>
  // Another version (or none) is not an error: an old file is a silent miss, replaced by the next write.
  if (f['version'] !== CACHE_VERSION || !Array.isArray(f['entries'])) return { entries: [], dropped: 0 }
  const entries = f['entries'].filter(isWellFormedEntry)
  const preCtime = f['entries'].filter(isPreCtimeEntry).length // dropped silently: replaced by the next write
  return { entries, dropped: f['entries'].length - entries.length - preCtime }
}

async function readFileEntries(cachePath: string): Promise<CacheEntry[] | null> {
  try {
    const { entries, dropped } = entriesOf(JSON.parse(await readFile(cachePath, 'utf-8')))
    if (dropped > 0) logProblem('read', 'unexpected shape')
    return entries
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logProblem('read', err)
    return null
  }
}

/** Hit iff an entry has this database and window and a fingerprint equal to the CURRENT one. */
export async function readCachedResults(dbPath: string, timeFloor: string, cacheDir?: string): Promise<ParsedProviderCall[] | null> {
  const fp = await dbFingerprint(dbPath)
  if (!fp) return null
  const cachePath = getCachePath(cacheDir)
  if (cachePath === null) return null
  const entries = await readFileEntries(cachePath)
  const hit = entries?.find((e) => e.dbPath === dbPath && e.timeFloor === timeFloor && sameFingerprint(e.fp, fp))
  return hit ? hit.calls : null
}

/**
 * Stores the result of a SUCCESSFUL parse, empty included, with `observedBefore`: the fingerprint taken BEFORE the
 * parse, so a write during the parse makes the next lookup miss instead of serving a torn read twice. (Omitted: the
 * fingerprint at write time; only specs do that.) A failed parse must never be passed here.
 * The file is replaced atomically (temp file in the same directory, then rename), so a crash or a full disk
 * can never leave a torn cache; a write failure is logged and otherwise ignored.
 * Cross-process: the read-merge-rename below takes no lock, so two processes (two `serve` instances, or `serve` and a
 * one-shot command) can lose one another's entry: the last rename wins. The rename keeps the file whole (never torn);
 * the lost entry only costs one extra parse the next time that window is asked for, and the cache heals itself.
 */
export async function writeCachedResults(
  dbPath: string,
  calls: ParsedProviderCall[],
  timeFloor: string,
  cacheDir?: string,
  observedBefore?: DbFingerprint,
): Promise<void> {
  const fp = observedBefore ?? (await dbFingerprint(dbPath))
  if (!fp) return

  const target = getCachePath(cacheDir)
  if (target === null) return
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 }) // new directories only; an existing one is never changed
    await sweepStaleTmp(dirname(target))
    const entry: CacheEntry = { dbPath, timeFloor, fp, savedAt: Date.now(), calls }
    const existing = (await readFileEntries(target)) ?? []
    // Same window: replaced. Same database with another fingerprint: stale for good, dropped. The new entry always stays.
    const others = existing
      .filter((e) => !(e.dbPath === dbPath && (e.timeFloor === timeFloor || !sameFingerprint(e.fp, fp))))
      .sort((a, b) => a.savedAt - b.savedAt)
    const kept = others.slice(Math.max(0, others.length - (MAX_ENTRIES - 1))) // not slice(-n): slice(-0) keeps everything
    const parts = [...kept, entry].map((e) => JSON.stringify(e))
    const sizes = parts.map((p) => Buffer.byteLength(p) + 1)
    let total = sizes.reduce((n, size) => n + size, 0)
    while (parts.length > 1 && total > maxBytes) {
      parts.shift()
      total -= sizes.shift() ?? 0
    }
    // The file holds prompt text: owner-only, set at creation (the rename keeps it).
    await writeFile(tmp, `{"version":${CACHE_VERSION},"entries":[${parts.join(',')}]}`, { encoding: 'utf-8', mode: 0o600 })
    await rename(tmp, target)
  } catch (err) {
    logProblem('write', err)
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}
