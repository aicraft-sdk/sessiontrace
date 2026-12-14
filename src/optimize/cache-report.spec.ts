/**
 * Tests for cache efficiency report.
 * Uses vi.mock to avoid hitting a real SQLite database.
 * Follows the project's ESM mock pattern: .js extensions in import paths.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest'

vi.mock('../../src/timeline/index/query.js', () => ({
  queryEvents: vi.fn(),
}))

import { queryEvents } from '../timeline/index/query.js'
import { computeCacheReport } from './cache-report.js'
import type { TimelineEvent } from '../timeline/types.js'

const mockQueryEvents = queryEvents as ReturnType<typeof vi.fn>

// ---------------------------------------------------------------------------
// Fixture builder
// ---------------------------------------------------------------------------
function makeEvent(overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    ts: '2024-01-01T00:00:00.000Z',
    sessionId: 'sess-1',
    projectId: 'proj-1',
    cwd: '/proj',
    hookType: 'Stop',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Test 1: empty — no events with tokens_json → zeros + empty hottestSessions
// ---------------------------------------------------------------------------
describe('computeCacheReport', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns zero totals and empty hottestSessions when no events have tokens', async () => {
    mockQueryEvents.mockResolvedValue([
      makeEvent({ sessionId: 'sess-1' }),
      makeEvent({ sessionId: 'sess-2', ts: '2024-01-01T00:00:01.000Z' }),
    ])
    const report = await computeCacheReport()
    expect(report.totalCacheReads).toBe(0)
    expect(report.totalCacheCreations).toBe(0)
    expect(report.cacheHitRate).toBe(0)
    expect(report.cacheSavingsUSD).toBe(0)
    expect(report.hottestSessions).toEqual([])
  })

  // -------------------------------------------------------------------------
  // Test 2: cacheRead-only → hitRate = 1.0, savingsUSD > 0
  // -------------------------------------------------------------------------
  it('computes hitRate=1.0 when all cache activity is reads', async () => {
    mockQueryEvents.mockResolvedValue([
      makeEvent({ sessionId: 'sess-a', tokens: { cacheRead: 1000 } }),
      makeEvent({ sessionId: 'sess-a', ts: '2024-01-01T00:00:01.000Z', tokens: { cacheRead: 500 } }),
    ])
    const report = await computeCacheReport()
    expect(report.totalCacheReads).toBe(1500)
    expect(report.totalCacheCreations).toBe(0)
    expect(report.cacheHitRate).toBe(1.0)
    expect(report.cacheSavingsUSD).toBeGreaterThan(0)
  })

  // -------------------------------------------------------------------------
  // Test 3: cacheWrite-only → hitRate = 0, savingsUSD = 0
  // -------------------------------------------------------------------------
  it('computes hitRate=0 when all cache activity is writes (no reads)', async () => {
    mockQueryEvents.mockResolvedValue([
      makeEvent({ sessionId: 'sess-b', tokens: { cacheWrite: 2000 } }),
      makeEvent({ sessionId: 'sess-b', ts: '2024-01-01T00:00:01.000Z', tokens: { cacheWrite: 3000 } }),
    ])
    const report = await computeCacheReport()
    expect(report.totalCacheReads).toBe(0)
    expect(report.totalCacheCreations).toBe(5000)
    expect(report.cacheHitRate).toBe(0)
    expect(report.cacheSavingsUSD).toBe(0)
    expect(report.hottestSessions).toHaveLength(1)
    expect(report.hottestSessions[0]!.cacheReads).toBe(0)
  })

  // -------------------------------------------------------------------------
  // Test 4: mixed totals → correct fractional hitRate
  // -------------------------------------------------------------------------
  it('computes correct totals and fractional hitRate for mixed events', async () => {
    mockQueryEvents.mockResolvedValue([
      makeEvent({ sessionId: 'sess-c', tokens: { cacheRead: 300, cacheWrite: 700 } }),
      makeEvent({ sessionId: 'sess-c', ts: '2024-01-01T00:00:01.000Z', tokens: { cacheRead: 200, cacheWrite: 300 } }),
    ])
    const report = await computeCacheReport()
    expect(report.totalCacheReads).toBe(500)
    expect(report.totalCacheCreations).toBe(1000)
    // hitRate = 500 / (500 + 1000) = 0.3333...
    expect(report.cacheHitRate).toBeCloseTo(500 / 1500, 5)
  })

  // -------------------------------------------------------------------------
  // Test 5: multi-session ordering → hottestSessions is top-5 sorted desc
  // -------------------------------------------------------------------------
  it('returns top-5 sessions sorted descending by cacheReads', async () => {
    // 7 sessions with different cacheRead amounts
    const events: TimelineEvent[] = [
      makeEvent({ sessionId: 'sess-10', tokens: { cacheRead: 10 } }),
      makeEvent({ sessionId: 'sess-50', tokens: { cacheRead: 50 } }),
      makeEvent({ sessionId: 'sess-30', tokens: { cacheRead: 30 } }),
      makeEvent({ sessionId: 'sess-90', tokens: { cacheRead: 90 } }),
      makeEvent({ sessionId: 'sess-70', tokens: { cacheRead: 70 } }),
      makeEvent({ sessionId: 'sess-20', tokens: { cacheRead: 20 } }),
      makeEvent({ sessionId: 'sess-80', tokens: { cacheRead: 80 } }),
    ]
    mockQueryEvents.mockResolvedValue(events)
    const report = await computeCacheReport()
    expect(report.hottestSessions).toHaveLength(5)
    // First should be sess-90 (highest reads)
    expect(report.hottestSessions[0]!.sessionId).toBe('sess-90')
    expect(report.hottestSessions[1]!.sessionId).toBe('sess-80')
    expect(report.hottestSessions[2]!.sessionId).toBe('sess-70')
    expect(report.hottestSessions[3]!.sessionId).toBe('sess-50')
    expect(report.hottestSessions[4]!.sessionId).toBe('sess-30')
  })

  // -------------------------------------------------------------------------
  // Test 6: zero-denominator → hitRate = 0, no NaN
  // -------------------------------------------------------------------------
  it('returns cacheHitRate=0 (not NaN) when there is no cache activity at all', async () => {
    mockQueryEvents.mockResolvedValue([
      makeEvent({ sessionId: 'sess-d', tokens: { input: 100, output: 50 } }),
    ])
    const report = await computeCacheReport()
    expect(report.cacheHitRate).toBe(0)
    expect(Number.isNaN(report.cacheHitRate)).toBe(false)
    expect(report.cacheSavingsUSD).toBe(0)
  })

  // -------------------------------------------------------------------------
  // Test 7: savingsUSD uses Sonnet-4.6 pricing differential
  // -------------------------------------------------------------------------
  it('computes cacheSavingsUSD based on Sonnet-4.6 pricing differential', async () => {
    const cacheReadTokens = 10000
    mockQueryEvents.mockResolvedValue([
      makeEvent({ sessionId: 'sess-e', tokens: { cacheRead: cacheReadTokens } }),
    ])
    const report = await computeCacheReport()
    // savings = cacheReads * (inputCostPerToken - cacheReadCostPerToken)
    // for claude-sonnet-4-6: inputCostPerToken=3e-6, cacheReadCostPerToken=0.3e-6
    // savings = 10000 * (3e-6 - 0.3e-6) = 10000 * 2.7e-6 = 0.027
    expect(report.cacheSavingsUSD).toBeCloseTo(0.027, 6)
  })

  // -------------------------------------------------------------------------
  // Test 8: events without tokens are safely ignored (null guard)
  // -------------------------------------------------------------------------
  it('safely ignores events where tokens field is undefined', async () => {
    mockQueryEvents.mockResolvedValue([
      makeEvent({ sessionId: 'sess-f' }),                             // no tokens
      makeEvent({ sessionId: 'sess-f', tokens: undefined }),           // explicit undefined
      makeEvent({ sessionId: 'sess-f', tokens: { cacheRead: 200 } }), // valid
    ])
    const report = await computeCacheReport()
    expect(report.totalCacheReads).toBe(200)
    expect(report.cacheHitRate).toBe(1.0)
  })
})
