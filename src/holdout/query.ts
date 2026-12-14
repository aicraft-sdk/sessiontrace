// Thin wrapper around timeline/index/query.ts — NO new SQL. Both exports
// compose the existing queryEvents/sessionsForRange functions and the
// existing (session_id, ts) index.
import { queryEvents, sessionsForRange } from '../timeline/index/query.js'
import type { DatabaseSyncInstance } from '../timeline/index/db.js'

function sessionTokenTotalsBySession(
  filter: { since?: string; until?: string; untilExclusive?: string },
  db: DatabaseSyncInstance,
): Map<string, number> {
  const events = queryEvents(filter, db)
  const bySession = new Map<string, number>()
  for (const e of events) {
    if (!e.tokens) continue
    const total = (e.tokens.input ?? 0) + (e.tokens.output ?? 0) + (e.tokens.cacheRead ?? 0) + (e.tokens.cacheWrite ?? 0)
    if (total <= 0) continue
    bySession.set(e.sessionId, (bySession.get(e.sessionId) ?? 0) + total)
  }
  return bySession
}

export function sessionTokenTotals(
  filter: { since?: string; until?: string; untilExclusive?: string },
  db: DatabaseSyncInstance,
): number[] {
  return [...sessionTokenTotalsBySession(filter, db).values()]
}

// Partitions all sessions around `boundaryTs` into non-overlapping control
// (before) and treatment (after) windows for the `holdout` command.
//
// Two corrections vs a naive `{until: boundaryTs}` / `{since: boundaryTs}`
// split (REM-FIX, silent-failure-hunter finding, commits a96c197/eb6f094):
//
// 1. Half-open windows: control uses `untilExclusive` (ts < boundary) instead
//    of `until` (ts <= boundary); treatment keeps `since` (ts >= boundary).
//    An event with ts === boundaryTs now lands in exactly one window.
// 2. Sessions whose events span both windows (present in both the control
//    and treatment session-id sets) are excluded from BOTH windows entirely,
//    rather than being split into two partial per-window totals. Welch's
//    t-test (stats.ts) assumes independent samples per window — a
//    straddling session split across the boundary would otherwise inject
//    two non-independent partial totals into the comparison, inflating n
//    and breaking the i.i.d. assumption the statistic depends on.
export function partitionedSessionTokenTotals(
  boundaryTs: string,
  db: DatabaseSyncInstance,
): { control: number[]; treatment: number[] } {
  const controlBySession = sessionTokenTotalsBySession({ untilExclusive: boundaryTs }, db)
  const treatmentBySession = sessionTokenTotalsBySession({ since: boundaryTs }, db)
  const control: number[] = []
  for (const [sessionId, total] of controlBySession) {
    if (!treatmentBySession.has(sessionId)) control.push(total)
  }
  const treatment: number[] = []
  for (const [sessionId, total] of treatmentBySession) {
    if (!controlBySession.has(sessionId)) treatment.push(total)
  }
  return { control, treatment }
}

export function eventTimeRange(db: DatabaseSyncInstance): { earliest: string | null; latest: string | null } {
  const sessions = sessionsForRange({}, db)
  if (sessions.length === 0) return { earliest: null, latest: null }
  let earliest = sessions[0]!.firstTs
  let latest = sessions[0]!.lastTs
  for (const s of sessions) {
    if (s.firstTs < earliest) earliest = s.firstTs
    if (s.lastTs > latest) latest = s.lastTs
  }
  return { earliest, latest }
}
