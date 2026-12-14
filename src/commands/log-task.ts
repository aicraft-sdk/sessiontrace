import { REPORTED_OPEN_MS } from '../worklog/merge.js'
import type { StateCheck } from '../worklog/store.js'
import type { WorklogEvent } from '../worklog/types.js'

// The state check `tokentracker log report|archive` runs inside the store lock, together with the append
// (so the answer cannot go stale between the check and the write). Pure: the log is a parameter.

export interface TaskCheckInput {
  kind: 'report' | 'archive'
  taskId: string
  /** The event's id: an id already in the log means this is a retry, so nothing is written. */
  eventId: string
  /** The event time as it will be stored. */
  timestamp: string
  /** True when the caller passed `--timestamp` (then it may not precede the task's start). */
  explicitTimestamp: boolean
  now: number
}

/** The refusal for an --event-id that names a different event in the log (exit 2). */
export const ID_REUSED: StateCheck = { ok: false, code: 2, message: 'event id already used by a different event; pass a fresh --event-id for each call' }

/** 'newer' = a line of a future schema version names this task as started; 'unreadable' = a damaged line does. */
function unreadableStart(text: string, taskId: string): 'newer' | 'unreadable' | null {
  const idToken = JSON.stringify(taskId)
  let found: 'newer' | 'unreadable' | null = null
  for (const line of text.split('\n')) {
    if (!line.includes(idToken) || !line.includes('"task.started"')) continue
    try {
      const parsed = JSON.parse(line) as { schemaVersion?: unknown; taskID?: unknown } | null
      const v = parsed?.schemaVersion
      if (typeof v === 'number' && v > 1) return 'newer'
      // A readable current-version line only names this task through its own taskID; the id text elsewhere in it
      // (a project called "main", a tool called "claude") is coincidence, not a start we cannot read.
      if (typeof parsed !== 'object' || parsed === null || parsed.taskID !== taskId) continue
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
    }
    found = 'unreadable'
  }
  return found
}

/** Returns the check; notes for the caller (printed after a successful write) are pushed onto `notes`. */
export function taskCheck(input: TaskCheckInput, notes: string[]): (events: WorklogEvent[], text: string) => StateCheck {
  const { kind, taskId } = input
  return (events, text) => {
    const earlier = events.find((e) => e.id === input.eventId)
    if (earlier) {
      // A retry of an append that already landed is the same kind on the same task; anything else is a reused id.
      return earlier.kind === (kind === 'report' ? 'task.reported' : 'task.archived') && earlier.taskID === taskId ? { ok: 'skip' } : ID_REUSED
    }
    const mine = events.filter((e) => e.taskID === taskId)
    const started = mine.find((e) => e.kind === 'task.started')
    if (!started) {
      const why = unreadableStart(text, taskId)
      if (why === null) return { ok: false, code: 2, message: `unknown task ${taskId}` }
      // The task exists but this version cannot read its start: write the event (a newer reader can use it) and say so.
      notes.push(why === 'newer'
        ? `log has entries from a newer version; cannot verify task ${taskId}`
        : `the start line of task ${taskId} in the log is unreadable; cannot verify task ${taskId}`)
      return { ok: true }
    }
    if (mine.some((e) => e.kind === 'task.archived')) {
      return kind === 'report' ? { ok: false, code: 3, message: `task ${taskId} is archived; start a new task instead` } : { ok: 'skip' }
    }
    if (input.explicitTimestamp && Date.parse(input.timestamp) < Date.parse(started.timestamp)) {
      return { ok: false, code: 2, message: `--timestamp ${input.timestamp} is before the task started (${started.timestamp})` }
    }
    if (kind === 'report') {
      const lastAt = mine.reduce((latest, e) => Math.max(latest, Date.parse(e.timestamp)), -Infinity)
      if (input.now - lastAt >= REPORTED_OPEN_MS) notes.push('task already shows Done (24h rule); it had no event for 24 hours. This report was recorded and counts as new activity')
    }
    return { ok: true }
  }
}
