// Cost-endpoint helper extracted from server.ts to keep it under the 500-LOC cap.
// Determines the diagnostic reason for a /api/cost.json response.
import { queryEvents } from './index/query.js'
import { attributeCosts, buildCostSummary } from './cost-attribution.js'
import { FALLBACK_PRICING } from '../models.js'
import { getHooksStatus } from '../commands/init-hooks.js'
import { claudeHookProvider, cursorHookProvider } from '../commands/init-hooks.js'

type CostReason = 'ok' | 'no-events' | 'no-token-data' | 'unknown-model'

interface CostPayload {
  session: string
  found: boolean
  reason: CostReason
  hooksInstalled: boolean | null
  modelName: string | null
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

/**
 * Build the cost payload for a given session id.
 * Includes diagnostic reason and hooksInstalled when no cost data is available.
 */
export async function buildCostPayload(sessionId: string): Promise<CostPayload> {
  const events = queryEvents({ sessions: [sessionId], limit: 10000 })

  // Determine reason
  let reason: CostReason = 'ok'
  let hooksInstalled: boolean | null = null
  let modelName: string | null = null

  if (events.length === 0) {
    reason = 'no-events'
    hooksInstalled = await detectHooksInstalled()
  } else {
    // Check if any event has token data (TimelineEvent.tokens nested object)
    const hasTokenData = events.some(
      e => e.tokens && (
        (e.tokens.input ?? 0) > 0 ||
        (e.tokens.output ?? 0) > 0 ||
        (e.tokens.cacheRead ?? 0) > 0
      ),
    )
    if (!hasTokenData) {
      reason = 'no-token-data'
    }
  }

  const costMap = attributeCosts(events, FALLBACK_PRICING)

  // Check for unknown-model: if events exist but costMap is empty and reason is
  // still 'ok', check whether any event's model is missing from pricing.
  if (reason === 'ok' && events.length > 0 && costMap.size === 0) {
    const modelsInEvents = [
      ...new Set(
        (events as Array<typeof events[number] & { model?: string }>)
          .map(e => e.model)
          .filter((m): m is string => !!m),
      ),
    ]
    if (modelsInEvents.length > 0) {
      reason = 'unknown-model'
      modelName = modelsInEvents[0] ?? null
    } else {
      reason = 'no-token-data'
    }
  }

  const found = costMap.size > 0
  const top10 = buildCostSummary(costMap, 10).map(e => {
    const ev = events.find(ev => ev.toolUseId === e.toolUseId)
    return {
      toolUseId: e.toolUseId,
      costUSD: e.costUSD,
      tokensIn: e.tokensIn,
      tokensOut: e.tokensOut,
      cacheRead: e.cacheRead,
      cacheWrite: e.cacheWrite,
      toolName: ev?.toolName ?? null,
      hookType: ev?.hookType ?? null,
    }
  })
  const nodes = Array.from(costMap.entries()).map(([id, e]) => ({
    toolUseId: id,
    costUSD: e.costUSD,
    tokensIn: e.tokensIn,
    tokensOut: e.tokensOut,
    cacheRead: e.cacheRead,
    cacheWrite: e.cacheWrite,
  }))

  return { session: sessionId, found, reason, hooksInstalled, modelName, nodes, top10 }
}
