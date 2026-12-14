import { getSqliteLoadError, isSqliteAvailable, openDatabase } from '../sqlite.js'
import { isBusyError, parseBubbles, validateSchema, type Pace } from './cursor-db.js'
import type { ParsedProviderCall } from './types.js'

// The unit of work that runs in the worker thread (or in-thread in unit tests): open the database,
// check the schema, optionally parse. The request and the result are plain data (structured-clone safe).

export type CursorTaskRequest = {
  kind: 'parse' | 'diagnose'
  dbPath: string
  /** ISO lower bound of the parse (already floored to the UTC day by the caller). */
  timeFloor: string
}

export type CursorTaskResult =
  | { status: 'ok'; calls: ParsedProviderCall[]; skippedRows?: number }
  | { status: 'busy'; message: string }
  | { status: 'sqlite-unavailable'; message: string }
  | { status: 'cannot-open'; message: string }
  | { status: 'schema-mismatch' }

/** Opens read-only; a locked database is `busy`, any other unexpected failure throws (the runner makes it a provider error). */
export async function runCursorTask(req: CursorTaskRequest, pace?: Pace): Promise<CursorTaskResult> {
  if (!isSqliteAvailable()) return { status: 'sqlite-unavailable', message: getSqliteLoadError() }
  let db: ReturnType<typeof openDatabase>
  try {
    db = openDatabase(req.dbPath)
  } catch (err) {
    if (isBusyError(err)) return { status: 'busy', message: err instanceof Error ? err.message : String(err) }
    return { status: 'cannot-open', message: err instanceof Error ? err.message : String(err) }
  }
  try {
    if (!validateSchema(db)) return { status: 'schema-mismatch' }
    if (req.kind === 'diagnose') return { status: 'ok', calls: [] }
    const stats = { skippedRows: 0 }
    const calls = await parseBubbles(db, new Set<string>(), req.timeFloor, pace, stats)
    return { status: 'ok', calls, ...(stats.skippedRows > 0 ? { skippedRows: stats.skippedRows } : {}) }
  } catch (err) {
    if (isBusyError(err)) return { status: 'busy', message: err instanceof Error ? err.message : String(err) }
    throw err
  } finally {
    db.close()
  }
}

export interface TaskPacerOptions { sliceMs?: number; sleepMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }

/**
 * Lets the parse run for `sliceMs`, then sleeps `sleepMs`: the worker never has the main thread to protect,
 * but a busy machine (load 10+) should not have one reader hog a core and the disk for minutes.
 */
export function createTaskPacer(opts: TaskPacerOptions = {}): Pace {
  const { sliceMs = 100, sleepMs = 10, now = Date.now, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = opts
  let sliceStart = now()
  return async () => {
    if (now() - sliceStart < sliceMs) return
    await sleep(sleepMs)
    sliceStart = now()
  }
}
