import { lstat } from 'node:fs/promises'
import { StoreNotRegularError, StoreSymlinkError } from './store-protocol.js'

// One stat of the report log per request. The source collector takes it and hands it to the report
// reader, so `reportLog.exists`, the report source diagnostic, the change stamp and the reader's cache
// key all come from the same observation of the file (the log is written by other processes at any time).

export type LogStat =
  | { state: 'absent' }
  | { state: 'ok'; size: number; /** Full precision, not floored. */ mtimeMs: number }
  | { state: 'error'; error: unknown }

export async function statReportLog(file: string): Promise<LogStat> {
  try {
    // lstat, not stat: a symlinked store (dangling or not) and a FIFO/device/directory are refusals the readers name,
    // never "no report log yet" and never something to open.
    const st = await lstat(file)
    if (st.isSymbolicLink()) return { state: 'error', error: new StoreSymlinkError() }
    if (!st.isFile()) return { state: 'error', error: new StoreNotRegularError() }
    return { state: 'ok', size: st.size, mtimeMs: st.mtimeMs }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' }
    return { state: 'error', error: err }
  }
}

/** Cache key / stamp part: changes with the size or the mtime, at full precision. */
export function logStatKey(s: LogStat): string {
  return s.state === 'ok' ? `${s.size}@${s.mtimeMs}` : '0@0'
}
