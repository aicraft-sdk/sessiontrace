import type { ProjectRef, SourceSession, TaskView, WorklogEvent, WorklogSource } from './types.js'
import { minuteFloor } from './time.js'
import { refFor } from './project-root.js'

// Report folding and the merge of reported tasks with passive sessions
// (BC-5, BC-6, Decision 6). Pure: no I/O, the clock is a parameter.

/** Same value as LIVE_THRESHOLD_MS in timeline/server.ts, so the work log and the tracker's live badge agree (Decision 6). */
export const DERIVED_LIVE_MS = 10 * 60_000
/** A reported task with no event for this long (counted from its latest report, or its start if it has none) is Done: Factory Log's rule, computed at read time, never written. */
export const REPORTED_OPEN_MS = 24 * 60 * 60_000
/** A report starting this long after a session began still claims it. */
const CLAIM_LEAD_MS = 5 * 60_000

export interface ReportedTask {
  taskID: string
  /** The latest title the agent gave (the start's, unless a later report renamed the task). */
  title: string
  summaries: string[]
  project: ProjectRef
  startedAt: number
  /** Latest accepted event time. */
  lastAt: number
  archivedAt?: number
  status: 'Doing' | 'Done'
  /** Reporting tool of the start event (`claude`, `cursor`, ...). */
  tool: string
  /** Session ids agents named on any accepted event. */
  sessionIDs: string[]
  /** Minute-floored epoch ms of every accepted event, sorted and unique: each one is activity. */
  points: number[]
}

export interface FoldNotes {
  /** Reports and archives whose task id has no earlier `task.started`. */
  ignoredUnknown: number
  /** Second starts, second archives and reports after the first archive (first archive wins). */
  duplicateOrLate: number
  /** An event id reused by an event of another kind or task: ignored like a duplicate, but a writer bug worth naming. */
  conflictingId: number
}

const uniqueSorted = (xs: number[]): number[] => [...new Set(xs)].sort((a, b) => a - b)

/** Folds log events, in file order, into one task per id. Deterministic for logs with duplicates or hand edits. */
export function foldReports(events: WorklogEvent[], now: number): { tasks: ReportedTask[]; notes: FoldNotes } {
  const notes: FoldNotes = { ignoredUnknown: 0, duplicateOrLate: 0, conflictingId: 0 }
  const byId = new Map<string, ReportedTask>()
  const absorb = (t: ReportedTask, ev: WorklogEvent, at: number): void => {
    if (ev.taskTitle) t.title = ev.taskTitle
    if (ev.summary) t.summaries.push(ev.summary)
    const sid = ev.source.sessionID
    if (sid && !t.sessionIDs.includes(sid)) t.sessionIDs.push(sid)
    t.points.push(minuteFloor(at))
    t.lastAt = Math.max(t.lastAt, at)
  }
  const seenIds = new Map<string, { kind: WorklogEvent['kind']; taskID: string }>()
  for (const ev of events) {
    // A retried append (same --event-id) or a copied line must not count twice.
    const earlier = seenIds.get(ev.id)
    if (earlier) {
      if (earlier.kind === ev.kind && earlier.taskID === ev.taskID) notes.duplicateOrLate++
      else notes.conflictingId++
      continue
    }
    seenIds.set(ev.id, { kind: ev.kind, taskID: ev.taskID })
    const at = Date.parse(ev.timestamp)
    const known = byId.get(ev.taskID)
    if (ev.kind === 'task.started') {
      if (known) {
        notes.duplicateOrLate++
        continue
      }
      const t: ReportedTask = {
        taskID: ev.taskID, title: ev.taskTitle ?? ev.taskID, summaries: [], project: refFor(ev.project.path), startedAt: at, lastAt: at,
        status: 'Doing', tool: ev.source.tool, sessionIDs: [], points: [],
      }
      absorb(t, ev, at)
      byId.set(ev.taskID, t)
    } else if (!known) {
      notes.ignoredUnknown++
    } else if (known.archivedAt !== undefined) {
      notes.duplicateOrLate++
    } else {
      absorb(known, ev, at)
      if (ev.kind === 'task.archived') known.archivedAt = at
    }
  }
  const tasks = [...byId.values()].map((t) => ({
    ...t,
    points: uniqueSorted(t.points),
    status: t.archivedAt !== undefined || now - t.lastAt >= REPORTED_OPEN_MS ? ('Done' as const) : ('Doing' as const),
  }))
  return { tasks, notes }
}

/** Size of the overlap between a session and a report's claim window; -1 when they do not touch. */
function overlap(s: SourceSession, t: ReportedTask): number {
  const lo = Math.max(s.points[0]!, t.startedAt - CLAIM_LEAD_MS)
  const hi = Math.min(s.points[s.points.length - 1]!, t.archivedAt ?? t.lastAt)
  return hi >= lo ? hi - lo : -1
}

/** BC-5: same project only; a session id the report named wins, then the largest overlap, then the later start. */
function claimant(s: SourceSession, reported: ReportedTask[]): ReportedTask | null {
  const sameProject = reported.filter((t) => t.project.key === s.project.key)
  const named = sameProject.filter((t) => t.sessionIDs.includes(s.sessionId))
  const pool = named.length > 0 ? named : sameProject
  let best: ReportedTask | null = null
  let bestScore = -1
  for (const t of pool) {
    const score = Math.max(overlap(s, t), named.length > 0 ? 0 : -1)
    if (score < 0) continue
    if (!best || score > bestScore || (score === bestScore && (t.startedAt > best.startedAt || (t.startedAt === best.startedAt && t.taskID > best.taskID)))) {
      best = t
      bestScore = score
    }
  }
  return best
}

/**
 * One day's tasks. Passive sessions with points in the day become derived tasks unless a reported task claims them
 * (then they are listed in its `attributed`, as `source:sessionId`, and show its title). Every in-day point of every
 * session and every in-day report event counts as activity of its project.
 */
export function mergeTasks(
  passive: SourceSession[],
  reported: ReportedTask[],
  day: { start: number; end: number },
  now: number,
): { tasks: TaskView[]; pointsByProject: Map<string, number[]> } {
  const inDay = (p: number): boolean => p >= day.start && p < day.end
  const sessions = passive.filter((s) => s.points.some(inDay))
  const claims = new Map<string, SourceSession[]>()
  const derived: TaskView[] = []
  const points = new Map<string, number[]>()
  const addPoints = (key: string, ps: number[]): void => {
    points.set(key, [...(points.get(key) ?? []), ...ps])
  }

  for (const s of sessions) {
    const inD = s.points.filter(inDay)
    addPoints(s.project.key, inD)
    const owner = claimant(s, reported)
    if (owner) {
      claims.set(owner.taskID, [...(claims.get(owner.taskID) ?? []), s])
      continue
    }
    const lastTs = inD[inD.length - 1]!
    derived.push({
      id: `${s.source}:${s.sessionId}`, kind: 'derived', title: s.title, titleKind: s.titleKind,
      status: now - lastTs <= DERIVED_LIVE_MS ? 'Doing' : 'Done',
      project: s.project, sources: [s.source], firstTs: inD[0]!, lastTs,
    })
  }

  const reportedViews: TaskView[] = []
  for (const t of reported) {
    const mine = claims.get(t.taskID) ?? []
    const eventPoints = t.points.filter(inDay)
    const inD = uniqueSorted([...eventPoints, ...mine.flatMap((s) => s.points.filter(inDay))])
    if (inD.length === 0) continue
    addPoints(t.project.key, eventPoints)
    const sources: WorklogSource[] = ['report', ...new Set(mine.map((s) => s.source))]
    reportedViews.push({
      id: `report:${t.taskID}`, kind: 'reported', title: t.title, titleKind: 'report',
      ...(t.summaries.length > 0 ? { summary: t.summaries[t.summaries.length - 1]!, summaries: [...t.summaries] } : {}),
      status: t.status, project: t.project, sources, firstTs: inD[0]!, lastTs: inD[inD.length - 1]!,
      attributed: mine.map((s) => `${s.source}:${s.sessionId}`),
    })
  }

  return {
    tasks: [...derived, ...reportedViews],
    pointsByProject: new Map([...points].map(([k, ps]) => [k, uniqueSorted(ps)])),
  }
}
