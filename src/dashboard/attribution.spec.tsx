import { describe, it, expect } from 'vitest'
import type { ProjectSummary, SessionSummary } from '../types.js'
import { buildTagAttribution } from './attribution-panel.js'

function makeSession(overrides: Partial<SessionSummary> & { sessionId: string; totalCostUSD: number }): SessionSummary {
  return {
    project: 'test-project',
    firstTimestamp: '2026-04-01T00:00:00.000Z',
    lastTimestamp: '2026-04-01T01:00:00.000Z',
    totalInputTokens: 1000,
    totalOutputTokens: 500,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    apiCalls: 1,
    turns: [],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
    ...overrides,
  }
}

function makeProject(projectName: string, sessions: SessionSummary[]): ProjectSummary {
  return {
    project: projectName,
    projectPath: `/home/user/${projectName}`,
    sessions,
    totalCostUSD: sessions.reduce((s, ss) => s + ss.totalCostUSD, 0),
    totalApiCalls: sessions.reduce((s, ss) => s + ss.apiCalls, 0),
  }
}

describe('buildTagAttribution', () => {
  it('returns empty array when given no projects', () => {
    const rows = buildTagAttribution([])
    expect(rows).toHaveLength(0)
  })

  it('places single-tag session in that tag bucket with correct totals', () => {
    const session = makeSession({
      sessionId: 'sess-1',
      totalCostUSD: 0.10,
      totalInputTokens: 1000,
      totalOutputTokens: 500,
      tags: ['billing'],
    })
    const projects = [makeProject('proj-a', [session])]
    const rows = buildTagAttribution(projects)
    const billing = rows.find(r => r.tag === 'billing')
    expect(billing).toBeDefined()
    expect(billing!.sessions).toBe(1)
    expect(billing!.costUSD).toBeCloseTo(0.10)
    expect(billing!.pct).toBeCloseTo(100)
  })

  it('sorts buckets descending by costUSD, with (untagged) always last', () => {
    const sessions = [
      makeSession({ sessionId: 'a', totalCostUSD: 0.50, tags: ['alpha'] }),
      makeSession({ sessionId: 'b', totalCostUSD: 1.20, tags: ['beta'] }),
      makeSession({ sessionId: 'c', totalCostUSD: 0.30 }), // untagged
    ]
    const projects = [makeProject('proj', sessions)]
    const rows = buildTagAttribution(projects)
    expect(rows[0]!.tag).toBe('beta')
    expect(rows[1]!.tag).toBe('alpha')
    expect(rows[rows.length - 1]!.tag).toBe('(untagged)')
  })

  it('places session with no tags in (untagged) bucket', () => {
    const session = makeSession({ sessionId: 's1', totalCostUSD: 0.05, tags: [] })
    const session2 = makeSession({ sessionId: 's2', totalCostUSD: 0.08 }) // undefined tags
    const projects = [makeProject('p', [session, session2])]
    const rows = buildTagAttribution(projects)
    const untagged = rows.find(r => r.tag === '(untagged)')
    expect(untagged).toBeDefined()
    expect(untagged!.sessions).toBe(2)
    expect(untagged!.costUSD).toBeCloseTo(0.13)
  })

  it('counts multi-tagged session in each of its tag buckets', () => {
    const session = makeSession({
      sessionId: 'multi',
      totalCostUSD: 1.00,
      totalInputTokens: 2000,
      totalOutputTokens: 800,
      tags: ['tagA', 'tagB'],
    })
    const projects = [makeProject('proj', [session])]
    const rows = buildTagAttribution(projects)
    const a = rows.find(r => r.tag === 'tagA')
    const b = rows.find(r => r.tag === 'tagB')
    expect(a).toBeDefined()
    expect(b).toBeDefined()
    expect(a!.sessions).toBe(1)
    expect(b!.sessions).toBe(1)
    expect(a!.costUSD).toBeCloseTo(1.00)
    expect(b!.costUSD).toBeCloseTo(1.00)
  })

  it('pct values sum to approximately 100% when there are no multi-tagged sessions', () => {
    const sessions = [
      makeSession({ sessionId: 'x1', totalCostUSD: 0.60, tags: ['frontend'] }),
      makeSession({ sessionId: 'x2', totalCostUSD: 0.40, tags: ['backend'] }),
    ]
    const projects = [makeProject('proj', sessions)]
    const rows = buildTagAttribution(projects)
    const total = rows.reduce((s, r) => s + r.pct, 0)
    expect(total).toBeCloseTo(100, 0)
  })

  it('returns pct = 0 for all rows when total cost is 0', () => {
    const session = makeSession({ sessionId: 'free', totalCostUSD: 0, tags: ['test'] })
    const projects = [makeProject('p', [session])]
    const rows = buildTagAttribution(projects)
    for (const row of rows) {
      expect(row.pct).toBe(0)
    }
  })

  // M2: pct denominator must be the true pre-bucketing project total, not the
  // inflated sum of buckets. For a session with 2 tags, each bucket should
  // get pct = 100% (cost/trueTotal) and the sum should exceed 100%.
  it('uses project total as pct denominator so multi-tagged sessions sum pct > 100', () => {
    const session = makeSession({
      sessionId: 'multi2',
      totalCostUSD: 1.00,
      tags: ['tagX', 'tagY'],
    })
    const projects = [makeProject('proj', [session])]
    const rows = buildTagAttribution(projects)
    const x = rows.find(r => r.tag === 'tagX')
    const y = rows.find(r => r.tag === 'tagY')
    expect(x).toBeDefined()
    expect(y).toBeDefined()
    // Each bucket has cost 1.00; denominator is project total 1.00 → pct 100% each
    expect(x!.pct).toBeCloseTo(100, 1)
    expect(y!.pct).toBeCloseTo(100, 1)
    // Sum should exceed 100% (double-counting signal)
    const sum = rows.reduce((s, r) => s + r.pct, 0)
    expect(sum).toBeGreaterThan(100.5)
  })
})
