// Tests for `tokentracker validate` — TDD first.
// Uses vi.mock to inject controlled cache/parse doubles so we can
// plant deliberate cost drift without touching the filesystem.
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { DailyCache, DailyEntry } from '../daily-cache.js'
import type { ProjectSummary } from '../types.js'

// ─── shared factory helpers ────────────────────────────────────────────────

function makeEntry(date: string, cost: number, sessions = 1): DailyEntry {
  return {
    date,
    cost,
    estimatedCost: 0,
    calls: 2,
    sessions,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    editTurns: 1,
    oneShotTurns: 1,
    models: {},
    categories: {},
    providers: {},
  }
}

function makeProject(date: string, costUSD: number): ProjectSummary {
  const emptyCategoryBreakdown = {} as ProjectSummary['sessions'][0]['categoryBreakdown']
  return {
    project: 'test-project',
    projectPath: '/test',
    totalCostUSD: costUSD,
    totalApiCalls: 2,
    sessions: [
      {
        sessionId: 'sess-abc123',
        project: 'test-project',
        firstTimestamp: `${date}T10:00:00Z`,
        lastTimestamp: `${date}T11:00:00Z`,
        totalCostUSD: costUSD,
        totalInputTokens: 1000,
        totalOutputTokens: 200,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
        apiCalls: 2,
        modelBreakdown: {},
        toolBreakdown: {},
        mcpBreakdown: {},
        bashBreakdown: {},
        categoryBreakdown: emptyCategoryBreakdown,
        turns: [
          {
            userMessage: 'test',
            timestamp: `${date}T10:00:00Z`,
            sessionId: 'sess-abc123',
            category: 'general',
            hasEdits: true,
            retries: 0,
            assistantCalls: [
              {
                provider: 'claude',
                model: 'claude-opus-4',
                usage: {
                  inputTokens: 1000,
                  outputTokens: 200,
                  cacheCreationInputTokens: 0,
                  cacheReadInputTokens: 0,
                  cachedInputTokens: 0,
                  reasoningTokens: 0,
                  webSearchRequests: 0,
                },
                costUSD,
                tools: [],
                mcpTools: [],
                hasAgentSpawn: false,
                hasPlanMode: false,
                speed: 'standard',
                timestamp: `${date}T10:00:00Z`,
                bashCommands: [],
                deduplicationKey: `dk-${date}-${costUSD}`,
              },
            ],
          },
        ],
      },
    ],
  }
}

// ─── module-level mocks (must be at top level for vi.mock hoisting) ────────

vi.mock('../daily-cache.js', () => ({
  loadDailyCache: vi.fn(),
  DAILY_CACHE_VERSION: 3,
}))

vi.mock('../parser/providers.js', () => ({
  parseAllSessions: vi.fn(),
  clearSessionCache: vi.fn(),
}))

vi.mock('../day-aggregator.js', () => ({
  aggregateProjectsIntoDays: vi.fn(),
}))

// ─── import after mocks ────────────────────────────────────────────────────

import { loadDailyCache } from '../daily-cache.js'
import { parseAllSessions, clearSessionCache } from '../parser/providers.js'
import { aggregateProjectsIntoDays } from '../day-aggregator.js'
import { validateCore } from './validate.js'

const mockedLoadDailyCache = vi.mocked(loadDailyCache)
const mockedParseAllSessions = vi.mocked(parseAllSessions)
const mockedAggregateProjectsIntoDays = vi.mocked(aggregateProjectsIntoDays)
const mockedClearSessionCache = vi.mocked(clearSessionCache)

// ─── tests ─────────────────────────────────────────────────────────────────

describe('validateCore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('detects cost drift when computed exceeds cached by more than tolerance', async () => {
    const date = '2026-04-28'
    const cachedCost = 1.00
    const computedCost = 1.05 // drift = $0.05 > default tolerance 0.001

    const cache: DailyCache = {
      version: 3,
      lastComputedDate: date,
      days: [makeEntry(date, cachedCost)],
    }
    mockedLoadDailyCache.mockResolvedValue(cache)
    mockedParseAllSessions.mockResolvedValue([makeProject(date, computedCost)])
    mockedAggregateProjectsIntoDays.mockReturnValue([makeEntry(date, computedCost)])

    const result = await validateCore({ tolerance: 0.001 })

    expect(result.ok).toBe(false)
    expect(result.diffs.length).toBeGreaterThanOrEqual(1)
    const costDiff = result.diffs.find(d => d.field === 'cost' && d.bucket === date)
    expect(costDiff).toBeDefined()
    expect(costDiff!.cached).toBeCloseTo(cachedCost)
    expect(costDiff!.computed).toBeCloseTo(computedCost)
    expect(Math.abs(costDiff!.delta)).toBeGreaterThan(0.001)
  })

  it('returns ok=true and empty diffs when computed matches cached within tolerance', async () => {
    const date = '2026-04-28'
    const cost = 1.00

    const cache: DailyCache = {
      version: 3,
      lastComputedDate: date,
      days: [makeEntry(date, cost)],
    }
    mockedLoadDailyCache.mockResolvedValue(cache)
    mockedParseAllSessions.mockResolvedValue([makeProject(date, cost)])
    mockedAggregateProjectsIntoDays.mockReturnValue([makeEntry(date, cost)])

    const result = await validateCore({ tolerance: 0.001 })

    expect(result.ok).toBe(true)
    expect(result.diffs).toHaveLength(0)
  })

  it('calls clearSessionCache before parseAllSessions to bypass in-memory cache', async () => {
    const date = '2026-04-28'
    const cost = 1.00
    const cache: DailyCache = {
      version: 3,
      lastComputedDate: date,
      days: [makeEntry(date, cost)],
    }
    mockedLoadDailyCache.mockResolvedValue(cache)
    mockedParseAllSessions.mockResolvedValue([makeProject(date, cost)])
    mockedAggregateProjectsIntoDays.mockReturnValue([makeEntry(date, cost)])

    await validateCore({ tolerance: 0.001 })

    expect(mockedClearSessionCache).toHaveBeenCalledOnce()
  })

  it('detects inputTokens drift', async () => {
    const date = '2026-01-01'
    const cachedEntry = makeEntry(date, 1)
    // Override inputTokens on the cached entry so cached=1000, computed=1001
    cachedEntry.inputTokens = 1000
    const cache: DailyCache = {
      version: 3,
      lastComputedDate: date,
      days: [cachedEntry],
    }
    const computedEntry = makeEntry(date, 1)
    computedEntry.inputTokens = 1001

    mockedLoadDailyCache.mockResolvedValue(cache)
    mockedParseAllSessions.mockResolvedValue([makeProject(date, 1)])
    mockedAggregateProjectsIntoDays.mockReturnValue([computedEntry])

    const result = await validateCore({ provider: 'all', tolerance: 0.001 })
    expect(result.ok).toBe(false)
    const tokenDiff = result.diffs.find(d => d.field === 'inputTokens')
    expect(tokenDiff).toBeDefined()
    expect(tokenDiff?.delta).toBe(1)
  })

  it('reports ok=false when computed has dates absent from cache', async () => {
    const cache: DailyCache = {
      version: 3,
      lastComputedDate: '2026-01-01',
      days: [],
    }
    const computedEntry = makeEntry('2026-01-01', 1)

    mockedLoadDailyCache.mockResolvedValue(cache)
    mockedParseAllSessions.mockResolvedValue([makeProject('2026-01-01', 1)])
    mockedAggregateProjectsIntoDays.mockReturnValue([computedEntry])

    const result = await validateCore({ provider: 'all', tolerance: 0.001 })
    expect(result.ok).toBe(false)
    expect(result.diffs.length).toBeGreaterThan(0)
  })

  it('filters to a single session when --session is provided', async () => {
    const date = '2026-04-28'
    const session = 'sess-abc123'
    const cachedCost = 2.00
    const computedCost = 2.03 // drift exceeds tolerance

    const cache: DailyCache = {
      version: 3,
      lastComputedDate: date,
      days: [makeEntry(date, cachedCost)],
    }
    mockedLoadDailyCache.mockResolvedValue(cache)
    mockedParseAllSessions.mockResolvedValue([makeProject(date, computedCost)])
    mockedAggregateProjectsIntoDays.mockReturnValue([makeEntry(date, computedCost)])

    const result = await validateCore({ session, tolerance: 0.001 })

    // When a session filter is given, parseAllSessions is still called (to
    // re-derive fresh data) but the result reports the session id used.
    expect(result.sampleSessionId).toBe(session)
  })
})
