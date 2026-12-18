/**
 * Per-session alert metrics, read from the session's own events and transcript (no hook token counts, which Claude Code
 * does not send):
 *   session_cost  USD the session has cost so far (transcript model calls, the same total the tracker shows)
 *   retry_loop    how many tool calls sit in retry loops (the same detector the timeline's anomaly overlay uses)
 * Pure given its deps; the real deps read the scanner and the transcript.
 */
import { detectAnomalies } from '../timeline/anomalies.js'
import { sessionCost, sessionEventsFrom, type SessionCost } from '../timeline/session-cost.js'
import { defaultScanner } from '../timeline/session-scan.js'
import type { TimelineEvent } from '../timeline/types.js'
import type { AlertMetric } from './rules.js'

export const SESSION_METRICS: readonly AlertMetric[] = ['session_cost', 'retry_loop']

export type SessionMetricDeps = {
  events(sessionId: string): Promise<TimelineEvent[]>
  cost(sessionId: string, events: TimelineEvent[]): Promise<SessionCost>
}

export const defaultSessionMetricDeps: SessionMetricDeps = {
  events: (id) => sessionEventsFrom(defaultScanner, id),
  cost: (id, events) => sessionCost(id, events),
}

/** Only the metrics asked for are computed: reading the transcript for cost is the slow part. */
export async function computeSessionMetrics(
  sessionId: string,
  wanted: ReadonlySet<AlertMetric>,
  deps: SessionMetricDeps = defaultSessionMetricDeps,
): Promise<Map<AlertMetric, number>> {
  const out = new Map<AlertMetric, number>()
  if (!wanted.has('session_cost') && !wanted.has('retry_loop')) return out
  const events = await deps.events(sessionId)
  let costMap: Map<string, { costUSD: number }> | undefined
  if (wanted.has('session_cost')) {
    const cost = await deps.cost(sessionId, events)
    out.set('session_cost', cost.totalUSD)
    costMap = new Map([...cost.costMap.entries()].map(([k, v]) => [k, { costUSD: v.costUSD }]))
  }
  if (wanted.has('retry_loop')) {
    out.set('retry_loop', detectAnomalies(events, costMap).filter((a) => a.type === 'retry_loop').length)
  }
  return out
}
