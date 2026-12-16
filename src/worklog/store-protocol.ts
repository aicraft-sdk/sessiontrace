import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'

// Cross-process append protocol for the work log report store (Decision 5).
//
// It is a deliberate COPY, not an import, of the ADR-0015 mkdir mutex in
// optimize/settings-writer.ts: that one fails fast, carries optimize-specific
// error text and pulls in modules a multi-process test worker cannot load.
// Differences from it (ADR-0059): a bounded wait instead of failing at once, a
// 10 s age rule for a lock without a marker (a crash between mkdir and the marker
// write), and a reclaim mutex so two waiters never both delete a lock they judged
// stale. The marker format is the same: `{pid, hostname, createdAt}` in `<lock>/info.json`.
//
// This module imports only node: builtins and uses no TS-only runtime syntax
// (no enums, namespaces or parameter properties), so `node --experimental-strip-types`
// can load it in the append-worker used by the multi-process spec.

export interface LockOptions {
  /** Longest wait for a live holder before LockTimeoutError. */
  timeoutMs?: number
  /** Base pause between attempts (0-25 ms of jitter is added). */
  retryMs?: number
  /** A lock directory without a readable marker is stale once its mtime is this old. */
  staleMarkerlessMs?: number
  /** Where a failed lock release is reported, once per lock path (default: stderr). */
  warn?: (message: string) => void
  /** Largest log lockedAppendIf will read whole under the lock (default MAX_RMW_BYTES). */
  maxReadBytes?: number
}

/** The log is bigger than lockedAppendIf is willing to read into memory while holding the lock. */
export class LogTooLargeError extends Error {
  readonly sizeBytes: number
  readonly limitBytes: number
  constructor(file: string, sizeBytes: number, limitBytes: number) {
    super(`the work log ${file} is too large to check safely (${sizeBytes} bytes, limit ${limitBytes}); move or archive it and start a new log`)
    this.name = 'LogTooLargeError'
    this.sizeBytes = sizeBytes
    this.limitBytes = limitBytes
  }
}

/** Read-modify-write ceiling: a real log is KiB to a few MiB; past this it is a runaway or abuse, not data. */
export const MAX_RMW_BYTES = 64 * 1024 * 1024

/** The store lock stayed held by a live process for the whole wait budget. */
export class LockTimeoutError extends Error {
  readonly lockPath: string
  constructor(message: string, lockPath: string) {
    super(message)
    this.name = 'LockTimeoutError'
    this.lockPath = lockPath
  }
}

/** One event line is a few hundred bytes; anything bigger is a bug or abuse, never data. */
export const MAX_LINE_BYTES = 16 * 1024
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_RETRY_MS = 15
const DEFAULT_STALE_MARKERLESS_MS = 10_000
/** A `.lock.reclaim` directory older than this was orphaned by a crash inside a millisecond-long section. */
const ORPHAN_RECLAIM_MS = 10_000
/** The critical section is a read plus one append (<50 ms): a marker older than this belongs to a hung or vanished holder. */
const MAX_HOLD_MS = 60_000
/** Reclaim attempts (with the mutex held) per call: the second covers a first re-check that found a lock re-taken by a live holder. */
const MAX_RECLAIMS = 2
const JITTER_MS = 25
const DIR_MODE = 0o700
const FILE_MODE = 0o600

interface Marker { pid: number; hostname: string; createdAt: string }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM = the process exists but is not ours: alive. Only ESRCH proves it is gone.
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function readMarker(lockPath: string): Promise<Marker | null> {
  try {
    const raw = JSON.parse(await readFile(join(lockPath, 'info.json'), 'utf8')) as Partial<Marker>
    if (typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0) {
      return { pid: raw.pid, hostname: String(raw.hostname ?? ''), createdAt: String(raw.createdAt ?? '') }
    }
    return null
  } catch (err) {
    // A marker that is missing, half-written or not JSON is "no marker"; real I/O faults propagate.
    if (err instanceof SyntaxError) return null
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
}

/** Age of a directory by mtime; null when it is already gone. */
async function ageMs(path: string): Promise<number | null> {
  try {
    return Date.now() - (await stat(path)).mtimeMs
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

type Verdict = { stale: boolean; holder: string }

/**
 * Stale = the marker is older than MAX_HOLD_MS (age beats pid liveness: a recycled or hung pid must not pin the
 * lock) or, on this host, names a dead pid. A marker from another or an unnamed host is judged by age alone: a
 * hostname mismatch is not proof of death (shared home, container, renamed host). With no marker, the lock dir is
 * older than staleMarkerlessMs.
 */
async function judge(lockPath: string, staleMarkerlessMs: number): Promise<Verdict | 'gone'> {
  const marker = await readMarker(lockPath)
  if (marker) {
    const holder = `pid ${marker.pid}`
    const created = Date.parse(marker.createdAt)
    const overAge = Number.isFinite(created)
      ? Date.now() - created > MAX_HOLD_MS
      : ((await ageMs(lockPath)) ?? 0) > MAX_HOLD_MS
    if (overAge) return { stale: true, holder }
    if (marker.hostname !== '' && marker.hostname === hostname()) return { stale: !isAlive(marker.pid), holder }
    return { stale: false, holder }
  }
  const age = await ageMs(lockPath)
  if (age === null) return 'gone'
  return { stale: age >= staleMarkerlessMs, holder: '(no marker)' }
}

/**
 * Deletes `lockPath` only if it is still stale when re-checked under the reclaim mutex.
 * 'deleted' = it removed the lock; 'live' = it held the mutex but the re-check found a live holder; 'busy' = another
 * process holds the mutex.
 * @internal exported for specs
 */
export async function tryReclaim(lockPath: string, staleMarkerlessMs: number): Promise<'deleted' | 'live' | 'busy'> {
  const reclaimPath = `${lockPath}.reclaim`
  try {
    await mkdir(reclaimPath, { mode: DIR_MODE })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    const age = await ageMs(reclaimPath)
    if (age !== null && age >= ORPHAN_RECLAIM_MS) await rm(reclaimPath, { recursive: true, force: true })
    return 'busy'
  }
  try {
    const again = await judge(lockPath, staleMarkerlessMs)
    if (again !== 'gone' && again.stale) {
      await rm(lockPath, { recursive: true, force: true })
      return 'deleted'
    }
    return 'live'
  } finally {
    await rm(reclaimPath, { recursive: true, force: true })
  }
}

const warned = new Set<string>()
function warnOnce(key: string, message: string, warn: ((m: string) => void) | undefined): void {
  if (warned.has(key)) return
  warned.add(key)
  ;(warn ?? ((m: string) => { process.stderr.write(`${m}\n`) }))(message)
}

function sameHolder(a: Marker, b: Marker): boolean {
  return a.pid === b.pid && a.createdAt === b.createdAt && a.hostname === b.hostname
}

/** Removes the lock only while its marker still names this holder; a reclaimed-and-retaken lock is someone else's. */
async function release(lockPath: string, mine: Marker, warn: ((m: string) => void) | undefined): Promise<void> {
  try {
    const now = await readMarker(lockPath)
    if (!now || !sameHolder(now, mine)) return
    await rm(lockPath, { recursive: true, force: true })
  } catch (err) {
    warnOnce(lockPath, `sessiontrace: could not release the work log lock ${lockPath} (${(err as NodeJS.ErrnoException).code ?? 'error'}); it is reclaimed automatically once stale`, warn)
  }
}

/**
 * Runs `fn` while holding `<file>.lock` (a missing parent dir is created 0700; an existing one is never modified). Waits for a live
 * holder up to `timeoutMs`, then throws LockTimeoutError naming the lock path. Always releases.
 */
export async function withStoreLock<T>(file: string, fn: () => Promise<T> | T, opts: LockOptions = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS
  const staleMarkerlessMs = opts.staleMarkerlessMs ?? DEFAULT_STALE_MARKERLESS_MS
  const lockPath = `${file}.lock`
  const dir = dirname(file)
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  const deadline = Date.now() + timeoutMs
  let reclaims = 0
  let holder = '(no marker)'
  for (;;) {
    try {
      await mkdir(lockPath, { mode: DIR_MODE })
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    const verdict = await judge(lockPath, staleMarkerlessMs)
    if (verdict === 'gone') continue
    holder = verdict.holder
    if (verdict.stale && reclaims < MAX_RECLAIMS) {
      // Losing the mutex race ('busy') costs no attempt: wait like everyone else and look again.
      const res = await tryReclaim(lockPath, staleMarkerlessMs)
      if (res !== 'busy') reclaims++
      if (res === 'deleted') continue
    }
    if (Date.now() >= deadline) {
      const who = holder === '(no marker)' ? 'locked (no marker)' : `locked by ${holder}`
      throw new LockTimeoutError(`work log store is ${who}: ${lockPath}`, lockPath)
    }
    await sleep(retryMs + Math.floor(Math.random() * JITTER_MS))
  }
  const marker: Marker = { pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() }
  try {
    // Without a marker other processes could not tell this live holder from a crashed one: abort rather than run unmarked.
    await writeFile(join(lockPath, 'info.json'), JSON.stringify(marker), { mode: FILE_MODE })
  } catch (err) {
    // Same identity rule as release: a lock that now carries another holder's marker is theirs, not ours to delete.
    const now = await readMarker(lockPath).catch(() => null)
    if (!now || sameHolder(now, marker)) await rm(lockPath, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }
  try {
    return await fn()
  } finally {
    await release(lockPath, marker, opts.warn)
  }
}

/** The store FILE is a symbolic link: following it would append to, chmod or create something the caller did not name. */
export class StoreSymlinkError extends Error {
  readonly code = 'ERR_STORE_SYMLINK'
  constructor() {
    super('report log path is a symbolic link; refusing to follow')
    this.name = 'StoreSymlinkError'
  }
}

/** The store path is a FIFO, a device, a directory or anything else that is not a regular file: opening it could block forever. */
export class StoreNotRegularError extends Error {
  readonly code = 'ERR_STORE_NOT_REGULAR'
  constructor() {
    super('report log path is not a regular file')
    this.name = 'StoreNotRegularError'
  }
}

/** The store file exists and belongs to another user: appending to it is refused (fail closed, like the EPERM of a chmod). */
export class StoreForeignOwnerError extends Error {
  readonly code = 'ERR_STORE_FOREIGN_OWNER'
  constructor() {
    super('report log is owned by another user; refusing to write')
    this.name = 'StoreForeignOwnerError'
  }
}

/** Undefined on platforms without it (Windows): openNoFollow then falls back to an lstat check. */
const O_NOFOLLOW: number = fsConstants.O_NOFOLLOW ?? 0
/** Opening a FIFO without it blocks until a peer shows up; with it the open returns and fstat tells us what we got. */
const O_NONBLOCK: number = fsConstants.O_NONBLOCK ?? 0

/** Refuses a symlinked or non-regular store FILE by path, before any lock, directory or file is created. A missing file is fine. */
async function refuseUnsafePath(file: string): Promise<void> {
  try {
    const st = await lstat(file)
    if (st.isSymbolicLink()) throw new StoreSymlinkError()
    if (!st.isFile()) throw new StoreNotRegularError()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/**
 * Opens the store FILE without following a final symlink (O_NOFOLLOW; an lstat check where the flag does not exist)
 * and without blocking on a FIFO (O_NONBLOCK), then requires fstat to say it is a regular file (StoreNotRegularError,
 * handle closed). Directory components may be symlinks, as before. ELOOP becomes StoreSymlinkError. Other errors
 * (ENOENT...) propagate.
 */
export async function openNoFollow(file: string, flags: number, mode?: number): Promise<FileHandle> {
  if (O_NOFOLLOW === 0) await refuseUnsafePath(file)
  let fh: FileHandle
  try {
    fh = await open(file, flags | O_NOFOLLOW | O_NONBLOCK, mode)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new StoreSymlinkError()
    throw err
  }
  try {
    if (!(await fh.stat()).isFile()) throw new StoreNotRegularError()
  } catch (err) {
    await fh.close().catch(() => undefined)
    throw err
  }
  return fh
}

/** One open, one write, fsync, close. Closes off a partial last line first (same write) so it cannot swallow this event. */
async function appendOne(file: string, line: string): Promise<void> {
  if (line.includes('\n') && line.indexOf('\n') !== line.length - 1) throw new Error('work log line must not contain a newline')
  const body = line.endsWith('\n') ? line.slice(0, -1) : line
  if (Buffer.byteLength(body, 'utf8') > MAX_LINE_BYTES) throw new Error(`work log line too long (over ${MAX_LINE_BYTES} bytes)`)
  // O_RDWR|O_APPEND|O_CREAT is 'a+' (the last byte is read to close off a partial line); O_NOFOLLOW keeps a planted symlink from redirecting it.
  const fh = await openNoFollow(file, fsConstants.O_RDWR | fsConstants.O_APPEND | fsConstants.O_CREAT, FILE_MODE)
  try {
    const st = await fh.stat()
    // A store owned by someone else is theirs: no chmod and no append, whatever its mode says.
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new StoreForeignOwnerError()
    if ((st.mode & 0o077) !== 0) await fh.chmod(FILE_MODE)
    let prefix = ''
    if (st.size > 0) {
      const last = new Uint8Array(1)
      await fh.read(last, 0, 1, st.size - 1)
      if (last[0] !== 0x0a) prefix = '\n'
    }
    await fh.write(`${prefix}${body}\n`)
    await fh.sync()
  } finally {
    await fh.close()
  }
}

/** Appends one complete line under the store lock. Throws without writing when the line is invalid. */
export async function lockedAppendLine(file: string, line: string, opts: LockOptions = {}): Promise<void> {
  // Refuse before taking the lock: a symlinked or non-regular store must not even get a `.lock` directory or a created parent.
  await refuseUnsafePath(file)
  await withStoreLock(file, () => appendOne(file, line), opts)
}

/**
 * Reads the whole log, asks `decide(currentText)` for a line (or null for "write nothing") and appends it, all in
 * one lock hold, so a check that only one concurrent caller should pass cannot be passed by two.
 */
export async function lockedAppendIf(
  file: string,
  decide: (currentText: string) => string | null,
  opts: LockOptions = {},
): Promise<{ written: boolean; line?: string }> {
  await refuseUnsafePath(file)
  return withStoreLock(file, async () => {
    let text = ''
    try {
      const limit = opts.maxReadBytes ?? MAX_RMW_BYTES
      const fh = await openNoFollow(file, fsConstants.O_RDONLY)
      try {
        const size = (await fh.stat()).size
        if (size > limit) throw new LogTooLargeError(file, size, limit)
        text = await fh.readFile('utf8')
      } finally {
        await fh.close()
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const line = decide(text)
    if (line === null) return { written: false }
    await appendOne(file, line)
    return { written: true, line }
  }, opts)
}
