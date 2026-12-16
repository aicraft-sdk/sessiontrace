import { logStatKey, statReportLog, type LogStat } from './report-stat.js'
import type { WorklogDeps } from './deps.js'
import type { Diagnostics, LogProblem, SourceSession, TaskView, WorklogEvent } from './types.js'
import { foldReports, mergeTasks, type FoldNotes, type ReportedTask } from './merge.js'
import { excludeContextOf, isExcludedPath, refFor, resolveProjectRoot } from './project-root.js'
import { StoreNotRegularError, StoreSymlinkError } from './store-protocol.js'
import { MAX_READ_BYTES, LogReadRefusedError, logTooLargeReason, readLog, type ParsedLog } from './store.js'

// Report-log glue for the work log service (Decision 1 split rule): reads
// deps.reportLogFile when its size:mtime changed, folds it, resolves and filters
// the reported projects and merges the tasks with the passive sessions. The
// server never writes the log (Decision 6).

type SourceDiag = Diagnostics['sources']['report']

export interface ReportMerge {
  tasks: TaskView[]
  pointsByProject: Map<string, number[]>
  /** Reported projects dropped by the exclusion rules (counted once per project). */
  excluded: number
  excludedKeys: string[]
  diag: SourceDiag
  logProblems: LogProblem[]
}

type Window = { start: number; end: number }
type DayMerge = Pick<ReportMerge, 'tasks' | 'pointsByProject'>

/** The report merge of several days: the log is read, folded and filtered once, then merged per day. */
export interface ReportMergeDays extends Omit<ReportMerge, keyof DayMerge> {
  /** One entry per requested window, in order. */
  days: DayMerge[]
}

/** Sessions that can have a point inside the window (first and last point bracket it); keeps a long range from re-filtering every session per day. */
function overlapping(sessions: SourceSession[], day: Window): SourceSession[] {
  return sessions.filter((s) => s.points.length > 0 && s.points[0]! < day.end && s.points[s.points.length - 1]! >= day.start)
}

export interface ReportReader {
  /** `logStat`: the request's one stat of the log (from the source collector); without it the reader stats the file itself. */
  merge(sessions: SourceSession[], day: Window, now: number, logStat?: LogStat): Promise<ReportMerge>
  mergeDays(sessions: SourceSession[], days: Window[], now: number, logStat?: LogStat): Promise<ReportMergeDays>
  /** Epoch ms of the earliest accepted-or-not log event inside `window`, or null (no log, unreadable, or none there). */
  earliestEvent(window: Window, logStat?: LogStat): Promise<number | null>
  /** Source diagnostics for status.json: stat plus a cached read, never a day. */
  status(logStat?: LogStat): Promise<{ diag: SourceDiag; lastEventAt?: string }>
}

export interface ReportReaderOptions {
  /** Test seam: the log reader (counts reads). */
  read?: (file: string) => Promise<ParsedLog>
}

interface Loaded { key: string; log: ParsedLog; lastEventAt?: string }
type State = { kind: 'absent' } | { kind: 'failed'; reason: string } | { kind: 'ok'; loaded: Loaded }

/** errno-style codes plus the Node-internal ones a read of an oversized or odd file raises (ERR_STRING_TOO_LONG, ERR_FS_FILE_TOO_LARGE...). */
const FS_ERROR_CODE = /^(?:E[A-Z0-9]+|ERR_FS_[A-Z_]+|ERR_STRING_TOO_LONG|ERR_BUFFER_TOO_LARGE)$/
/** One stderr line per error code per minute: the UI polls, a persistent fault must not flood the log. */
const LOG_THROTTLE_MS = 60_000
/** The throttle remembers at most this many keys (distinct paths are attacker- or typo-driven); the oldest is forgotten first. */
const THROTTLE_MAX_KEYS = 256
const ABSENT_REASON = 'no report log yet (agents add entries with the sessiontrace log command)'
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** True at most once per LOG_THROTTLE_MS per key. A clock that stepped backwards (negative elapsed) counts as an expired window. */
function createThrottle(now: () => number): (key: string) => boolean {
  const last = new Map<string, number>()
  return (key) => {
    const t = now()
    const prev = last.get(key)
    const elapsed = prev === undefined ? Infinity : t - prev
    if (elapsed >= 0 && elapsed < LOG_THROTTLE_MS) return false
    last.delete(key)
    last.set(key, t)
    if (last.size > THROTTLE_MAX_KEYS) last.delete(last.keys().next().value as string)
    return true
  }
}

function latest(events: WorklogEvent[]): string | undefined {
  let best = -Infinity
  for (const e of events) best = Math.max(best, Date.parse(e.timestamp))
  return Number.isFinite(best) ? new Date(best).toISOString() : undefined
}

export function createReportReader(deps: WorklogDeps, opts: ReportReaderOptions = {}): ReportReader {
  const read = opts.read ?? readLog
  const ctx = excludeContextOf(deps)
  let cached: Loaded | null = null
  const shouldLog = createThrottle(deps.now)
  function logReadFailure(code: string): void {
    if (shouldLog(`read:${code}`)) console.error(`[worklog] report log could not be read (${code})`)
  }

  async function load(given?: LogStat): Promise<State> {
    const st = given ?? (await statReportLog(deps.reportLogFile))
    if (st.state === 'absent') {
      cached = null
      return { kind: 'absent' }
    }
    if (st.state === 'error') return failed(st.error)
    const key = logStatKey(st)
    if (cached?.key === key) return { kind: 'ok', loaded: cached }
    if (st.size > MAX_READ_BYTES) return failed(new LogReadRefusedError(st.size))
    try {
      const log = await read(deps.reportLogFile)
      cached = { key, log, lastEventAt: latest(log.events) }
      return { kind: 'ok', loaded: cached }
    } catch (err) {
      return failed(err)
    }
  }

  function failed(err: unknown): State {
    // The log is optional: a filesystem fault is a diagnostic. Anything else is a bug and propagates.
    const code = (err as NodeJS.ErrnoException).code ?? ''
    // Too large to read: the size guard, or Node's code-less RangeError ('Invalid string length') from the read itself.
    if (err instanceof LogReadRefusedError || (err instanceof RangeError && code === '')) {
      cached = null
      const reason = logTooLargeReason(err instanceof LogReadRefusedError ? err.sizeBytes : undefined)
      if (shouldLog('read:too-large')) console.error(`[worklog] ${reason}`)
      return { kind: 'failed', reason }
    }
    if (err instanceof StoreSymlinkError || err instanceof StoreNotRegularError) {
      cached = null
      if (shouldLog(`read:${err.code}`)) console.error(`[worklog] ${err.message}`)
      return { kind: 'failed', reason: err.message }
    }
    if (!FS_ERROR_CODE.test(code)) throw err
    cached = null
    logReadFailure(code)
    return { kind: 'failed', reason: `report log could not be read (${code})` }
  }

  function notesFor(log: ParsedLog, fold: FoldNotes): string[] {
    const malformed = log.problems.filter((p) => p.reason === 'malformed').length
    const future = log.problems.filter((p) => p.reason === 'future-version').length
    const notes: string[] = []
    if (malformed > 0) notes.push(`${plural(malformed, 'malformed line', 'malformed lines')} in the report log ${malformed === 1 ? 'was' : 'were'} skipped`)
    if (future > 0) notes.push(`${plural(future, 'line', 'lines')} in the report log ${future === 1 ? 'was' : 'were'} written by a newer version and ${future === 1 ? 'was' : 'were'} skipped`)
    if (log.truncatedTail) notes.push('a partial last line in the report log was ignored')
    if (fold.ignoredUnknown > 0) notes.push(`${plural(fold.ignoredUnknown, 'report', 'reports')} for ${fold.ignoredUnknown === 1 ? 'an unknown task was' : 'unknown tasks were'} ignored`)
    if (fold.duplicateOrLate > 0) notes.push(`${plural(fold.duplicateOrLate, 'duplicate or late report entry', 'duplicate or late report entries')} ${fold.duplicateOrLate === 1 ? 'was' : 'were'} ignored`)
    if (fold.conflictingId > 0) notes.push(`${plural(fold.conflictingId, 'report entry', 'report entries')} reused an event id of a different entry and ${fold.conflictingId === 1 ? 'was' : 'were'} ignored (conflicting id)`)
    return notes
  }

  function diagOf(loaded: Loaded, fold: FoldNotes, sessions?: number): SourceDiag {
    const notes = notesFor(loaded.log, fold)
    return {
      found: true,
      ...(sessions !== undefined ? { sessions } : {}),
      ...(loaded.lastEventAt ? { lastEventAt: loaded.lastEventAt } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    }
  }

  async function mergeDays(sessions: SourceSession[], days: Window[], now: number, logStat?: LogStat): Promise<ReportMergeDays> {
    const state = await load(logStat)
    const perDay = (kept: ReportedTask[]): DayMerge[] => days.map((day) => mergeTasks(overlapping(sessions, day), kept, day, now))
    if (state.kind !== 'ok') {
      const diag: SourceDiag = state.kind === 'absent' ? { found: false, reason: ABSENT_REASON } : { found: false, reason: state.reason }
      return { days: perDay([]), excluded: 0, excludedKeys: [], diag, logProblems: [] }
    }
    const { loaded } = state
    const { tasks, notes } = foldReports(loaded.log.events, now)
    const excluded = new Set<string>()
    const kept: ReportedTask[] = []
    for (const t of tasks) {
      const project = resolveRoot(t.project.path)
      if (isExcludedPath(project.path, ctx) || isExcludedPath(t.project.path, ctx)) {
        excluded.add(project.key)
        continue
      }
      kept.push({ ...t, project })
    }
    const merged = perDay(kept)
    const shown = new Set(merged.flatMap((m) => m.tasks.filter((t) => t.kind === 'reported').map((t) => t.id))).size
    return { days: merged, excluded: excluded.size, excludedKeys: [...excluded], diag: diagOf(loaded, notes, shown), logProblems: loaded.log.problems }
  }

  async function merge(sessions: SourceSession[], day: Window, now: number, logStat?: LogStat): Promise<ReportMerge> {
    const { days, ...rest } = await mergeDays(sessions, [day], now, logStat)
    return { ...days[0]!, ...rest }
  }

  /** One poisoned path must not fail the day: fall back to the path itself. */
  function resolveRoot(path: string): ReturnType<typeof refFor> {
    try {
      return resolveProjectRoot(path, deps.probe)
    } catch (err) {
      if (shouldLog(`root:${path}`)) console.error(`[worklog] could not resolve a reported project root (${(err as NodeJS.ErrnoException).code ?? 'error'})`)
      return refFor(path)
    }
  }

  async function status(logStat?: LogStat): Promise<{ diag: SourceDiag; lastEventAt?: string }> {
    const state = await load(logStat)
    if (state.kind === 'absent') return { diag: { found: false, reason: ABSENT_REASON } }
    if (state.kind === 'failed') return { diag: { found: false, reason: state.reason } }
    const { notes } = foldReports(state.loaded.log.events, deps.now())
    return { diag: diagOf(state.loaded, notes), ...(state.loaded.lastEventAt ? { lastEventAt: state.loaded.lastEventAt } : {}) }
  }

  async function earliestEvent(window: Window, logStat?: LogStat): Promise<number | null> {
    const state = await load(logStat)
    if (state.kind !== 'ok') return null
    let best = Infinity
    for (const e of state.loaded.log.events) {
      const at = Date.parse(e.timestamp)
      if (at >= window.start && at < window.end && at < best) best = at
    }
    return best === Infinity ? null : best
  }

  return { merge, mergeDays, earliestEvent, status }
}
