import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

// Directory listing and fs-fault classification for the Claude source, split
// out of claude.ts to keep every worklog file under the 400-line gate.

export interface ClaudeFileRef {
  file: string
  /** Parent session id: the file name, or the parent dir of a `subagents/` file. */
  sessionId: string
  subagent: boolean
  /** Encoded project dir name, e.g. `-fx-proj-a`; used only when a file has no cwd. */
  dirName: string
  size: number
  mtimeMs: number
}

const MISSING = new Set(['ENOENT', 'ENOTDIR'])
const DENIED = new Set(['EACCES', 'EPERM'])
const BROKEN = new Set(['ELOOP', 'ENAMETOOLONG'])
/** Failures caused by the data on disk (or a flaky mount): skipped and counted, never thrown. */
const DATA_FAULTS = new Set(['ELOOP', 'ENAMETOOLONG', 'EIO', 'ESTALE', 'EBUSY', 'ENXIO', 'EISDIR'])
/** Transient system-resource exhaustion: also skipped and counted, but logged as its own kind of problem. */
const RESOURCE_FAULTS = new Set(['EMFILE', 'ENFILE', 'ENOMEM'])

export function codeOf(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? ''
}
function isMissing(err: unknown): boolean { return MISSING.has(codeOf(err)) }
function isDenied(err: unknown): boolean { return DENIED.has(codeOf(err)) }
/**
 * A tolerated syscall failure. Everything else (EBADF, EINVAL, EFAULT: a closed
 * handle or a bad argument; Node `ERR_*` argument errors; plain bugs) is not a
 * property of the data and must keep propagating.
 */
function isErrno(err: unknown): boolean {
  const code = codeOf(err)
  return DATA_FAULTS.has(code) || RESOURCE_FAULTS.has(code)
}

/** Missing, permission-denied, data-fault or resource errno: safe to skip when a path is only being inspected. */
export function isSkippableFsError(err: unknown): boolean {
  return isMissing(err) || isDenied(err) || isErrno(err)
}

export type DirFailure = 'missing' | 'unreadable' | 'broken' | 'failed'

const FAILURE_LOG_INTERVAL_MS = 60_000
const failureLoggedAt = new Map<string, number>()

export function resetFailureLogForTest(): void { failureLoggedAt.clear() }

/** Server-side log, at most once per error code per minute so 5s status polling cannot spam; never includes a path. */
function logFailure(code: string, now: number = Date.now()): void {
  const last = failureLoggedAt.get(code)
  if (last !== undefined && now - last < FAILURE_LOG_INTERVAL_MS) return
  failureLoggedAt.set(code, now)
  if (RESOURCE_FAULTS.has(code)) console.error(`[worklog] out of system resources (${code}) while reading Claude transcripts; entries skipped`)
  else console.error(`[worklog] Claude projects directory cannot be read (${code})`)
}

/**
 * What to do with an error on ONE entry (project dir, subdir, transcript): a
 * missing entry is silently skipped, every tolerated errno failure (permission
 * denied, ELOOP, EIO, EMFILE...) is skipped AND counted so one bad entry cannot
 * fail the whole day. Anything else is a bug: throw.
 */
export function skipEntry(err: unknown, onDenied?: () => void, onBroken?: () => void): void {
  if (isMissing(err)) return
  if (isDenied(err)) { onDenied?.(); return }
  if (isErrno(err)) {
    if (RESOURCE_FAULTS.has(codeOf(err))) logFailure(codeOf(err))
    onBroken?.()
    return
  }
  throw err
}

/** Null only for a non-fs error (a bug), which must keep propagating. */
function failureOf(err: unknown): DirFailure | null {
  if (isMissing(err)) return 'missing'
  if (isDenied(err)) return 'unreadable'
  if (BROKEN.has(codeOf(err))) return 'broken'
  if (isErrno(err)) {
    logFailure(codeOf(err))
    return 'failed'
  }
  return null
}

export interface Listed {
  found: boolean
  /** Why `found` is false: missing, permission denied, a broken path (symlink loop, name too long), or any other fs failure. */
  reason?: DirFailure
  files: ClaudeFileRef[]
  /** Project sub-directories and transcript files skipped for permission reasons. */
  unreadable: number
  /** Entries skipped for a broken path or another errno failure (symlink loop, name too long, EIO...). */
  broken: number
}

export async function listClaudeFiles(projectsDir: string, sinceMs: number): Promise<Listed> {
  let dirs: string[]
  try {
    dirs = await readdir(projectsDir)
  } catch (err) {
    const reason = failureOf(err)
    if (reason) return { found: false, reason, files: [], unreadable: 0, broken: 0 }
    throw err
  }
  const files: ClaudeFileRef[] = []
  let unreadable = 0
  let broken = 0
  const onDenied = () => { unreadable++ }
  const onBroken = () => { broken++ }
  const consider = async (file: string, ref: Omit<ClaudeFileRef, 'file' | 'size' | 'mtimeMs'>) => {
    try {
      const st = await lstat(file)
      if (st.isSymbolicLink() || !st.isFile() || st.mtimeMs < sinceMs) return
      files.push({ file, ...ref, size: st.size, mtimeMs: st.mtimeMs })
    } catch (err) {
      skipEntry(err, onDenied, onBroken)
    }
  }
  const list = async (dir: string): Promise<string[]> => {
    try {
      return await readdir(dir)
    } catch (err) {
      skipEntry(err, onDenied, onBroken)
      return []
    }
  }
  for (const dirName of dirs.sort()) {
    const dir = join(projectsDir, dirName)
    for (const name of (await list(dir)).sort()) {
      if (name.endsWith('.jsonl')) {
        await consider(join(dir, name), { sessionId: name.slice(0, -'.jsonl'.length), subagent: false, dirName })
      } else {
        const subDir = join(dir, name, 'subagents')
        for (const sub of (await list(subDir)).sort()) {
          if (sub.endsWith('.jsonl')) await consider(join(subDir, sub), { sessionId: name, subagent: true, dirName })
        }
      }
    }
  }
  return { found: true, files, unreadable, broken }
}

/** Reads the directory (not just stat) so `status` and `day` cannot disagree about permissions. */
export async function claudeProjectsStatus(projectsDir: string): Promise<{ found: boolean; reason?: DirFailure }> {
  try {
    await readdir(projectsDir)
    return { found: true }
  } catch (err) {
    const reason = failureOf(err)
    if (reason) return { found: false, reason }
    throw err
  }
}
