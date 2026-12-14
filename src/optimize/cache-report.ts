/**
 * Cache efficiency report for the optimize subsystem.
 *
 * Queries the SQLite events index for cacheRead / cacheWrite token fields,
 * computes hit rate + USD savings, and surfaces the top-5 sessions by cache
 * reads.
 *
 * Pricing reference: FALLBACK_PRICING['claude-sonnet-4-6'] is used as a
 * heuristic — the per-event model is not always known.
 *   inputCostPerToken    = 3e-6
 *   cacheReadCostPerToken = 0.3e-6
 *   savings per read token = inputCostPerToken - cacheReadCostPerToken = 2.7e-6
 *
 * NOTE: cacheWrite tokens are NOT included in savings because writing to the
 * cache is MORE expensive than regular input (cache creation surcharge).
 */

import { queryEvents, type EventFilter } from '../timeline/index/query.js'
import { FALLBACK_PRICING } from '../models.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SessionCacheStats = {
  sessionId: string
  cacheReads: number
  cacheCreations: number
  savingsUSD: number
}

export type CacheReport = {
  totalCacheReads: number
  totalCacheCreations: number
  /** cacheReads / (cacheReads + cacheCreations), zero-safe (returns 0 when denominator is 0) */
  cacheHitRate: number
  /** USD saved versus no-cache baseline (reads × (inputCostPerToken − cacheReadCostPerToken)) */
  cacheSavingsUSD: number
  /** Top 5 sessions by cacheReads, sorted descending */
  hottestSessions: SessionCacheStats[]
}

// ---------------------------------------------------------------------------
// Pricing constants (Sonnet 4.6 heuristic)
// ---------------------------------------------------------------------------

const PRICING = FALLBACK_PRICING['claude-sonnet-4-6']!
const SAVINGS_PER_READ_TOKEN = PRICING.inputCostPerToken - PRICING.cacheReadCostPerToken

const TOP_N = 5

// ---------------------------------------------------------------------------
// computeCacheReport
// ---------------------------------------------------------------------------

/**
 * Compute the cache efficiency report from indexed SQLite events.
 *
 * @param filter  Optional EventFilter passed through to queryEvents.
 *                Useful for restricting the report to a time window.
 */
export async function computeCacheReport(filter: EventFilter = {}): Promise<CacheReport> {
  // queryEvents is synchronous in production; the await is harmless (resolves
  // immediately). Tests mock it with mockResolvedValue so the await is
  // required to unwrap the mock's Promise.
  // eslint-disable-next-line @typescript-eslint/await-thenable
  const events = await Promise.resolve(queryEvents(filter))

  // Per-session accumulator
  const sessionMap = new Map<string, { cacheReads: number; cacheCreations: number }>()

  let totalCacheReads = 0
  let totalCacheCreations = 0

  for (const event of events) {
    const cacheRead = event.tokens?.cacheRead ?? 0
    const cacheWrite = event.tokens?.cacheWrite ?? 0

    if (cacheRead === 0 && cacheWrite === 0) continue

    totalCacheReads += cacheRead
    totalCacheCreations += cacheWrite

    const sid = event.sessionId
    const existing = sessionMap.get(sid) ?? { cacheReads: 0, cacheCreations: 0 }
    existing.cacheReads += cacheRead
    existing.cacheCreations += cacheWrite
    sessionMap.set(sid, existing)
  }

  // Note: denominator is (reads + writes), not (input + reads) used by buildJsonReport.
  // Both are valid "hit rate" definitions. This formula treats a write event as a "miss"
  // (cache was not pre-populated), while buildJsonReport normalizes over total input tokens.
  const denominator = totalCacheReads + totalCacheCreations
  const cacheHitRate = denominator > 0 ? totalCacheReads / denominator : 0

  // Guard against NaN if cacheReadCostPerToken is missing from the pricing entry.
  const savingsRate = Number.isFinite(SAVINGS_PER_READ_TOKEN) ? SAVINGS_PER_READ_TOKEN : 0

  // Savings: only reads contribute (writes are MORE expensive, not savings)
  const cacheSavingsUSD = totalCacheReads * savingsRate

  // Top-N sessions by cache reads
  const sessionStats: SessionCacheStats[] = []
  for (const [sessionId, stats] of sessionMap) {
    sessionStats.push({
      sessionId,
      cacheReads: stats.cacheReads,
      cacheCreations: stats.cacheCreations,
      savingsUSD: stats.cacheReads * savingsRate,
    })
  }
  sessionStats.sort((a, b) => b.cacheReads - a.cacheReads)
  const hottestSessions = sessionStats.slice(0, TOP_N)

  return {
    totalCacheReads,
    totalCacheCreations,
    cacheHitRate,
    cacheSavingsUSD,
    hottestSessions,
  }
}
