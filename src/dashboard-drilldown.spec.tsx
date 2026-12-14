import { describe, it, expect } from 'vitest'

import { ProjectDrilldown } from './project-drilldown.js'
import { aggregateProjectIntoDays, aggregateProjectsIntoDays } from './day-aggregator.js'
import { shortProject } from './project-path.js'
import type { ProjectSummary, SessionSummary } from './types.js'

const EMPTY_CATEGORY_BREAKDOWN = {
  coding: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  debugging: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  feature: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  refactoring: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  testing: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  exploration: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  planning: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  delegation: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  git: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  'build/deploy': { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  conversation: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  brainstorming: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
  general: { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
}

function makeSession(id: string, timestamp: string, cost: number, calls: number): SessionSummary {
  return {
    sessionId: id,
    project: id,
    firstTimestamp: timestamp,
    lastTimestamp: timestamp,
    apiCalls: calls,
    totalInputTokens: calls * 100,
    totalOutputTokens: calls * 50,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalCostUSD: cost,
    modelBreakdown: {},
    toolBreakdown: {},
    bashBreakdown: {},
    mcpBreakdown: {},
    categoryBreakdown: EMPTY_CATEGORY_BREAKDOWN,
    turns: [{
      assistantCalls: [{
        timestamp,
        provider: 'claude',
        model: 'claude-sonnet-4-5',
        usage: {
          inputTokens: calls * 100,
          outputTokens: calls * 50,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          webSearchRequests: 0,
        },
        costUSD: cost,
        tools: [],
        bashCommands: [],
        mcpTools: [],
        hasAgentSpawn: false,
        hasPlanMode: false,
        deduplicationKey: `${timestamp}-${Math.random()}`,
        speed: 'standard',
      }],
      hasEdits: false,
      retries: 0,
      category: 'coding',
      userMessage: '',
      sessionId: '',
      timestamp,
    }],
  }
}

function makeProject(name: string, sessions: SessionSummary[]): ProjectSummary {
  const totalCost = sessions.reduce((s, x) => s + x.totalCostUSD, 0)
  const totalCalls = sessions.reduce((s, x) => s + x.apiCalls, 0)
  return {
    project: name,
    projectPath: name,
    sessions,
    totalApiCalls: totalCalls,
    totalCostUSD: totalCost,
  }
}

describe('ProjectDrilldown component (#93)', () => {
  it('is a callable React component', () => {
    expect(typeof ProjectDrilldown).toBe('function')
  })

  it('aggregateProjectIntoDays produces per-day rows for a populated project', () => {
    const project = makeProject('-Users-foo-projects-bar', [
      makeSession('s1', '2026-04-14T10:00:00Z', 1.5, 1),
      makeSession('s2', '2026-04-15T10:00:00Z', 2.0, 1),
    ])
    const days = aggregateProjectIntoDays(project)
    expect(days.length).toBe(2)
    const day14 = days.find(d => d.date === '2026-04-14')!
    const day15 = days.find(d => d.date === '2026-04-15')!
    expect(day14.calls).toBe(1)
    expect(day15.calls).toBe(1)
    expect(day14.cost).toBeCloseTo(1.5)
    expect(day15.cost).toBeCloseTo(2.0)
  })

  it('aggregateProjectIntoDays returns [] for project with no sessions', () => {
    const project = makeProject('-Users-foo-empty', [])
    expect(aggregateProjectIntoDays(project)).toEqual([])
  })

  it('aggregateProjectIntoDays totals reconcile with aggregateProjectsIntoDays for the same project', () => {
    const project = makeProject('-Users-foo-projects-bar', [
      makeSession('s1', '2026-04-14T10:00:00Z', 1.5, 1),
      makeSession('s2', '2026-04-15T10:00:00Z', 2.0, 1),
    ])
    const single = aggregateProjectIntoDays(project)
    const plural = aggregateProjectsIntoDays([project])
    expect(single).toEqual(plural)
  })

  it('drilldown header path goes through shortProject for UI consistency', () => {
    expect(shortProject('-Users-foo-Desktop-projects-tokentracker')).toBe('Desktop/projects/tokentracker')
    expect(shortProject('-tmp-test')).toBe('test')
  })
})
