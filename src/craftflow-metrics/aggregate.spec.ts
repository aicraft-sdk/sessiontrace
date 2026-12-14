import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { buildCraftflowFixtureTree } from '../__fixtures__/craftflow-metrics/build-tree.js'
import { collectCraftflowMetrics } from './collector.js'
import { aggregate, distinctSegmentAt, filterWorkflows, hostCounts, levels, matchesFilter, maxDepth, mean, median, projectRows } from './aggregate.js'
import type { WorkflowMetrics } from './types.js'

let tree: { root: string; cleanup(): void }
let all: WorkflowMetrics[]

beforeAll(async () => {
  tree = buildCraftflowFixtureTree()
  all = (await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })).workflows
})
afterAll(() => tree.cleanup())

describe('mean and median', () => {
  it('mean of nothing is null', () => {
    expect(mean([])).toBeNull()
    expect(mean([1, 2, 6])).toBe(3)
  })

  it('median even/odd', () => {
    expect(median([])).toBeNull()
    expect(median([5])).toBe(5)
    expect(median([9, 1, 5])).toBe(5)
    expect(median([4, 1, 3, 2])).toBe(2.5)
  })
})

describe('aggregate', () => {
  it('sums the fixture exactly', () => {
    expect(aggregate(all)).toEqual({
      count: 6,
      // wf1 600 + wf2 300 + wf3 1800 + wf4 600 + wf6 1200 + wf7 120
      totalDurationSeconds: 4620,
      meanDurationSeconds: 770,
      // sorted 120 300 600 600 1200 1800 -> (600 + 600) / 2
      medianDurationSeconds: 600,
      // wf1 .5, wf2 .5, wf7 0
      meanReworkRate: 1 / 3,
      totalRemediations: 1,
      totalStopFailures: 1,
      totalAgentInvocations: 4 + 3 + 1,
      agentTotals: { builder: 3, reviewer: 4, debugger: 1 },
      phaseTotals: { p1: 80 + 30 + 60, p2: 90 + 110 },
    })
  })

  it('an empty list has a zero count and null averages', () => {
    expect(aggregate([])).toEqual({
      count: 0, totalDurationSeconds: 0, meanDurationSeconds: null, medianDurationSeconds: null, meanReworkRate: null,
      totalRemediations: 0, totalStopFailures: 0, totalAgentInvocations: 0, agentTotals: {}, phaseTotals: {},
    })
  })

  it('workflows without a duration or a rework signal do not enter the means', () => {
    const none = { ...all[0]!, durationSeconds: null, reworkRate: null }
    const one = { ...all[0]!, durationSeconds: 10, reworkRate: 1 }
    const a = aggregate([none, one])
    expect(a.count).toBe(2)
    expect(a.meanDurationSeconds).toBe(10)
    expect(a.meanReworkRate).toBe(1)
  })
})

describe('path filter', () => {
  it('filter by path prefix', () => {
    expect(all.filter((w) => matchesFilter(w, [])).length).toBe(6)
    expect(all.filter((w) => matchesFilter(w, ['a'])).map((w) => w.workflowUuid).sort()).toEqual(['wf1', 'wf2'])
    expect(all.filter((w) => matchesFilter(w, ['deep', 'x'])).map((w) => w.workflowUuid)).toEqual(['wf7'])
    expect(all.filter((w) => matchesFilter(w, ['own', 'nope']))).toEqual([])
    expect(all.filter((w) => matchesFilter(w, ['a', 'deeper']))).toEqual([])
  })

  it('a path longer than the workflow path never matches', () => {
    expect(matchesFilter({ pathSegments: [] }, ['a'])).toBe(false)
  })

  it('levels per depth', () => {
    expect(maxDepth(all)).toBe(3)
    expect(distinctSegmentAt(all, 0)).toEqual(['a', 'b', 'b2', 'deep', 'own'])
    expect(levels(all, [])).toEqual([['a', 'b', 'b2', 'deep', 'own'], ['sprout', 'x'], ['y']])
    // choosing deep narrows level 1 to its children and level 2 to theirs
    expect(levels(all, ['deep'])).toEqual([['a', 'b', 'b2', 'deep', 'own'], ['x'], ['y']])
    expect(levels(all, ['own'])).toEqual([['a', 'b', 'b2', 'deep', 'own'], ['sprout'], []])
  })

  it('levels of nothing is empty', () => {
    expect(levels([], [])).toEqual([])
  })
})

describe('host counts and project rows', () => {
  it('counts hosts of the given rows', () => {
    expect(hostCounts(all)).toEqual({ 'claude-code': 3, cursor: 2, unknown: 1 })
    expect(hostCounts([])).toEqual({ 'claude-code': 0, cursor: 0, unknown: 0 })
  })

  it('projectRows groups by project and sorts by workflow count, then name', () => {
    const rows = projectRows(all)
    expect(rows.map((r) => [r.project, r.aggregate.count])).toEqual([
      ['a', 2], ['b', 1], ['b2', 1], ['deep/x/y', 1], ['own/sprout', 1],
    ])
    expect(rows[0]?.aggregate.totalDurationSeconds).toBe(900)
  })
})

describe('filterWorkflows', () => {
  it('applies the path and then the host', () => {
    const r = filterWorkflows(all, ['a'], 'cursor')
    expect(r.pathFiltered.map((w) => w.workflowUuid).sort()).toEqual(['wf1', 'wf2'])
    expect(r.filtered.map((w) => w.workflowUuid)).toEqual(['wf1'])
  })

  it('host all keeps every host', () => {
    expect(filterWorkflows(all, [], 'all').filtered).toHaveLength(6)
    expect(filterWorkflows(all, [], 'unknown').filtered.map((w) => w.workflowUuid)).toEqual(['wf4'])
  })
})

describe('aggregate with special agent and phase names', () => {
  it('sums __proto__, constructor and toString like any other name', () => {
    const mk = (n: number): WorkflowMetrics => {
      const row = { ...all[0]!, agentInvocations: {}, phaseSeconds: {}, agentInvocationTotal: 0 } as WorkflowMetrics
      for (const k of ['__proto__', 'constructor', 'toString']) {
        Object.defineProperty(row.agentInvocations, k, { value: n, enumerable: true, writable: true, configurable: true })
        Object.defineProperty(row.phaseSeconds, k, { value: n * 10, enumerable: true, writable: true, configurable: true })
      }
      return row
    }
    const a = aggregate([mk(1), mk(2)])
    for (const k of ['__proto__', 'constructor', 'toString']) {
      expect(Object.getOwnPropertyDescriptor(a.agentTotals, k)?.value, k).toBe(3)
      expect(Object.getOwnPropertyDescriptor(a.phaseTotals, k)?.value, k).toBe(30)
    }
    expect(Object.keys(JSON.parse(JSON.stringify(a)).agentTotals).sort()).toEqual(['__proto__', 'constructor', 'toString'])
  })
})
