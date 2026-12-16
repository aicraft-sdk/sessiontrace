import { readFile, lstat } from 'fs/promises'
import { readFileSync, lstatSync, createReadStream } from 'fs'
import { createInterface } from 'readline'
import { readEnv } from './env-names.js'

// Hard cap well below V8's 512 MB string limit even with split('\n') doubling.
// Stream threshold chosen as empirical breakeven between readFile+split peak
// memory and createReadStream+readline overhead for typical session files.
export const MAX_SESSION_FILE_BYTES = 128 * 1024 * 1024
export const STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024

export function verbose(): boolean {
  return readEnv('VERBOSE') === '1'
}

export function warn(msg: string): void {
  if (verbose()) process.stderr.write(`sessiontrace: ${msg}\n`)
}

async function readViaStream(filePath: string): Promise<string> {
  const chunks: string[] = []
  const stream = createReadStream(filePath, { encoding: 'utf-8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of rl) chunks.push(line)
  return chunks.join('\n')
}

export async function readSessionFile(filePath: string): Promise<string | null> {
  let size: number
  try {
    const lst = await lstat(filePath)
    if (lst.isSymbolicLink()) {
      warn(`refused symlink ${filePath}`)
      return null
    }
    size = lst.size
  } catch (err) {
    warn(`stat failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }

  if (size > MAX_SESSION_FILE_BYTES) {
    warn(`skipped oversize file ${filePath} (${size} bytes > cap ${MAX_SESSION_FILE_BYTES})`)
    return null
  }

  try {
    if (size >= STREAM_THRESHOLD_BYTES) return await readViaStream(filePath)
    return await readFile(filePath, 'utf-8')
  } catch (err) {
    warn(`read failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }
}

export function readSessionFileSync(filePath: string): string | null {
  let size: number
  try {
    const lst = lstatSync(filePath)
    if (lst.isSymbolicLink()) {
      warn(`refused symlink ${filePath}`)
      return null
    }
    size = lst.size
  } catch (err) {
    warn(`stat failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }

  if (size > MAX_SESSION_FILE_BYTES) {
    warn(`skipped oversize file ${filePath} (${size} bytes > cap ${MAX_SESSION_FILE_BYTES})`)
    return null
  }

  try {
    return readFileSync(filePath, 'utf-8')
  } catch (err) {
    warn(`read failed for ${filePath}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return null
  }
}

// Thrown (strict mode only) when a file could not be read completely. `kind` separates a file
// that is deterministically too big (safe to remember as skipped) from an I/O failure (retry it).
export class SessionReadError extends Error {
  constructor(readonly filePath: string, readonly kind: 'oversize' | 'io', readonly code: string) {
    super(`${kind === 'oversize' ? 'skipped oversize file' : 'read failed for'} ${filePath} (${code})`)
    this.name = 'SessionReadError'
  }
}

export type ReadLinesOptions = {
  // Report stat/stream failures and oversize files as a thrown SessionReadError instead of
  // warn + zero lines. Opt-in: every other caller keeps the lenient behavior.
  strict?: boolean
  // Stop yielding (without error) once aborted.
  signal?: AbortSignal
}

export async function* readSessionLines(filePath: string, opts: ReadLinesOptions = {}): AsyncGenerator<string> {
  const strict = opts.strict === true
  let size: number
  try {
    const lst = await lstat(filePath)
    if (lst.isSymbolicLink()) {
      warn(`refused symlink ${filePath}`)
      return
    }
    size = lst.size
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown'
    warn(`stat failed for ${filePath}: ${code}`)
    if (strict) throw new SessionReadError(filePath, 'io', code)
    return
  }

  if (size > MAX_SESSION_FILE_BYTES) {
    if (strict) throw new SessionReadError(filePath, 'oversize', String(size))
    warn(`skipped oversize file ${filePath} (${size} bytes > cap ${MAX_SESSION_FILE_BYTES})`)
    return
  }

  const stream = createReadStream(filePath, { encoding: 'utf-8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  // readline does not always surface an input error to its async iterator; capture it ourselves
  // so strict mode can never mistake a failed open for an empty file.
  const failure: { err: NodeJS.ErrnoException | null } = { err: null }
  stream.on('error', (err) => { failure.err = err; rl.close() })
  try {
    for await (const line of rl) {
      if (opts.signal?.aborted) return
      yield line
    }
  } catch (err) {
    failure.err ??= err as NodeJS.ErrnoException
  } finally {
    stream.destroy()
  }
  if (failure.err) {
    const code = failure.err.code ?? 'unknown'
    warn(`stream read failed for ${filePath}: ${code}`)
    if (strict) throw new SessionReadError(filePath, 'io', code)
  }
}
