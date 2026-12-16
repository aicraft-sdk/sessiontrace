// Per-session cost routes, extracted from server.ts to keep it under the 500-LOC cap: /api/cost.json (with the
// diagnostic reason when there is nothing to show), /api/anomalies.json and /api/roi.json. All three read the session's
// events the way the timeline shows them and price steps from the transcript (see session-cost.ts), so they agree with
// the Token Tracker and `sessiontrace mcp`.
import { buildCostSummary } from './cost-attribution.js'
import { detectAnomalies } from './anomalies.js'
import { computeSubagentRoi } from '../optimize/subagent-roi.js'
import { sessionCost, sessionEventsFrom, type SessionCostDeps } from './session-cost.js'
import type { TimelineEvent } from './types.js'
import { getHooksStatus } from '../commands/init-hooks.js'
import { claudeHookProvider, cursorHookProvider } from '../commands/init-hooks.js'

type CostReason = 'ok' | 'no-events' | 'no-token-data' | 'unknown-model'

interface CostPayload {
  session: string
  found: boolean
  reason: CostReason
  hooksInstalled: boolean | null
  modelName: string | null
  // Where per-step cost came from: the transcript's model calls (exact, matches the tracker), hook token counts, or none.
  source: 'transcript' | 'hooks' | 'none'
  // Sum of every step plus the 'session-root' bucket (model calls that ran no tool).
  totalUSD: number
  nodes: Array<{
    toolUseId: string
    costUSD: number
    tokensIn: number
    tokensOut: number
    cacheRead: number
    cacheWrite: number
  }>
  top10: Array<{
    toolUseId: string
    costUSD: number
    tokensIn: number
    tokensOut: number
    cacheRead: number
    cacheWrite: number
    toolName: string | null
    hookType: string | null
  }>
}

/**
 * Determine whether hooks are installed for any provider (claude or cursor)
 * using the user-scope settings file. Returns true if either provider has
 * hooks installed, false if neither does, null if we cannot determine.
 */
async function detectHooksInstalled(): Promise<boolean | null> {
  try {
    for (const prov of [claudeHookProvider, cursorHookProvider] as const) {
      const sp = prov.resolveSettingsPath('user')
      let settings: Record<string, unknown> = {}
      try {
        settings = (await prov.readSettings(sp)) as Record<string, unknown>
      } catch {
        // File missing — treat as not installed for this provider
      }
      const providerName = prov === claudeHookProvider ? 'claude' : 'cursor'
      const status = getHooksStatus(providerName, 'user', settings)
      if (status.installed) return true
    }
    return false
  } catch {
    return null
  }
}

type Scanner = { timeline: (q: { session: string }) => Promise<TimelineEvent[]> }

// The timeline page asks for a session's cost, anomalies and subagent ROI at once, and each needs the same events and
// step costs (a full read of the session and its transcript). Requests within SHARE_MS of each other share one read;
// the entry then expires, so a later request sees new events.
const SHARE_MS = 5_000
const SHARE_MAX = 4
type Shared = { at: number; scanner: Scanner; data: Promise<{ events: TimelineEvent[]; cost: Awaited<ReturnType<typeof sessionCost>> }> }
const shared = new Map<string, Shared>()

/** Events and step costs of a session, shared by requests that arrive together. Not shared when costDeps are injected (specs). */
export function sessionCostData(sessionId: string, scanner: Scanner, costDeps?: SessionCostDeps, now: () => number = Date.now) {
  const load = async () => {
    const events = await sessionEventsFrom(scanner, sessionId)
    return { events, cost: await sessionCost(sessionId, events, costDeps) }
  }
  if (costDeps) return load()
  const hit = shared.get(sessionId)
  if (hit && hit.scanner === scanner && now() - hit.at < SHARE_MS) return hit.data
  const entry: Shared = { at: now(), scanner, data: load() }
  entry.data.catch(() => { if (shared.get(sessionId) === entry) shared.delete(sessionId) })
  shared.delete(sessionId)
  shared.set(sessionId, entry)
  while (shared.size > SHARE_MAX) shared.delete(shared.keys().next().value as string)
  return entry.data
}

/**
 * Build the cost payload for a given session id.
 * Includes diagnostic reason and hooksInstalled when no cost data is available.
 */
export async function buildCostPayload(sessionId: string, scanner: Scanner, costDeps?: SessionCostDeps): Promise<CostPayload> {
  const { events, cost } = await sessionCostData(sessionId, scanner, costDeps)
  const costMap = cost.costMap

  let reason: CostReason = 'ok'
  let hooksInstalled: boolean | null = null
  let modelName: string | null = null

  if (events.length === 0 && cost.source !== 'transcript') {
    reason = 'no-events'
    hooksInstalled = await detectHooksInstalled()
  } else if (cost.source === 'none') {
    // Hook events with token counts that priced to nothing: the model has no price. Otherwise no tokens at all.
    const hasTokenData = events.some(e => e.tokens && ((e.tokens.input ?? 0) > 0 || (e.tokens.output ?? 0) > 0 || (e.tokens.cacheRead ?? 0) > 0))
    const models = [...new Set((events as Array<TimelineEvent & { model?: string }>).map(e => e.model).filter((m): m is string => !!m))]
    if (hasTokenData && models.length > 0) {
      reason = 'unknown-model'
      modelName = models[0] ?? null
    } else {
      reason = 'no-token-data'
    }
  }

  const found = costMap.size > 0 && cost.totalUSD > 0
  const toolNames = new Map<string, TimelineEvent>()
  for (const ev of events) if (ev.toolUseId && !toolNames.has(ev.toolUseId)) toolNames.set(ev.toolUseId, ev)
  const top10 = buildCostSummary(costMap, 10).filter(e => e.costUSD > 0).map(e => {
    const ev = toolNames.get(e.toolUseId)
    return {
      toolUseId: e.toolUseId,
      costUSD: e.costUSD,
      tokensIn: Math.round(e.tokensIn),
      tokensOut: Math.round(e.tokensOut),
      cacheRead: Math.round(e.cacheRead),
      cacheWrite: Math.round(e.cacheWrite),
      toolName: ev?.toolName ?? (e.toolUseId === 'session-root' ? 'Replies (no tool)' : null),
      hookType: ev?.hookType ?? null,
    }
  })
  const nodes = Array.from(costMap.entries()).map(([id, e]) => ({
    toolUseId: id,
    costUSD: e.costUSD,
    tokensIn: Math.round(e.tokensIn),
    tokensOut: Math.round(e.tokensOut),
    cacheRead: Math.round(e.cacheRead),
    cacheWrite: Math.round(e.cacheWrite),
  }))

  return { session: sessionId, found, reason, hooksInstalled, modelName, source: cost.source, totalUSD: cost.totalUSD, nodes, top10 }
}

function costsById(costMap: Map<string, { costUSD: number }>): Map<string, number> {
  return new Map(Array.from(costMap.entries()).map(([k, v]) => [k, v.costUSD]))
}

/** /api/anomalies.json: anomalies over the timeline's events, with step costs from the transcript. */
export async function buildAnomaliesPayload(sessionId: string, scanner: Scanner, costDeps?: SessionCostDeps) {
  const { events, cost: { costMap } } = await sessionCostData(sessionId, scanner, costDeps)
  const anomalies = detectAnomalies(events, new Map(Array.from(costMap.entries()).map(([k, v]) => [k, { costUSD: v.costUSD }])))
  const counts: Record<string, number> = {}
  for (const a of anomalies) counts[a.type] = (counts[a.type] ?? 0) + 1
  return { session: sessionId, found: anomalies.length > 0, anomalies, counts }
}

/** /api/roi.json: what each subagent spawn cost, from the same step costs. */
export async function buildRoiPayload(sessionId: string, scanner: Scanner, costDeps?: SessionCostDeps) {
  const { events, cost: { costMap } } = await sessionCostData(sessionId, scanner, costDeps)
  const rows = computeSubagentRoi(events, costsById(costMap))
  return { session: sessionId, found: rows.length > 0, rows }
}
