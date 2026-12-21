import { describe, it, expect } from 'vitest'
import { aggregateByBranch } from './branches.js'
import { prNumbersIn, prWorkIn } from './pr-signals.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary, ClassifiedTurn } from './types.js'

function call(ts: string, cost: number, extra: Partial<ParsedApiCall> = {}): ParsedApiCall {
  return {
    provider: 'claude', model: 'claude-sonnet-4-5',
    usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    costUSD: cost, tools: [], mcpTools: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard',
    timestamp: ts, bashCommands: [], deduplicationKey: `k-${ts}`, ...extra,
  }
}
function project(name: string, sessions: Array<{ id: string; calls: ParsedApiCall[] }>): ProjectSummary {
  const ss = sessions.map(s => ({
    sessionId: s.id,
    totalCostUSD: s.calls.reduce((n, c) => n + c.costUSD, 0),
    turns: [{ assistantCalls: s.calls, timestamp: s.calls[0]!.timestamp, sessionId: s.id, userMessage: '', category: 'coding', retries: 0, hasEdits: false } as ClassifiedTurn],
  }) as unknown as SessionSummary)
  return { project: name, projectPath: `/x/${name}`, sessions: ss, totalCostUSD: ss.reduce((n, s) => n + s.totalCostUSD, 0) } as unknown as ProjectSummary
}

describe('aggregateByBranch', () => {
  it('splits a session that switches branches turn by turn', () => {
    const p = project('app', [{ id: 's1', calls: [
      call('2026-01-01T10:00:00Z', 1, { gitBranch: 'feat/a' }),
      call('2026-01-01T10:01:00Z', 2, { gitBranch: 'feat/a' }),
      call('2026-01-01T10:02:00Z', 4, { gitBranch: 'fix/b' }),
    ] }])
    const r = aggregateByBranch([p])
    expect(r.rows.map(x => [x.branch, x.costUSD, x.sessions])).toEqual([['fix/b', 4, 1], ['feat/a', 3, 1]])
    expect(r.attributedCostUSD).toBe(7)
  })

  it('keeps the same branch name in two projects apart and carries the branch forward', () => {
    const a = project('a', [{ id: 's1', calls: [call('2026-01-01T10:00:00Z', 1, { gitBranch: 'main' }), call('2026-01-01T10:01:00Z', 1)] }])
    const b = project('b', [{ id: 's2', calls: [call('2026-01-01T10:00:00Z', 5, { gitBranch: 'main' })] }])
    const r = aggregateByBranch([a, b])
    expect(r.rows.map(x => [x.project, x.costUSD, x.calls])).toEqual([['b', 5, 1], ['a', 2, 2]])
  })

  it('reports sessions with no branch as unattributed, not as a row', () => {
    const p = project('cursor', [{ id: 's1', calls: [call('2026-01-01T10:00:00Z', 3, { provider: 'cursor' })] }])
    const r = aggregateByBranch([p])
    expect(r.rows).toEqual([])
    expect(r.unattributed).toEqual({ costUSD: 3, sessions: 1 })
  })

  it('collects PRs the agent opened and worked on from cached commands', () => {
    const p = project('app', [{ id: 's1', calls: [
      call('2026-01-01T10:00:00Z', 1, { gitBranch: 'feat/a', prWork: { created: 1, numbers: [42] } }),
    ] }])
    const [row] = aggregateByBranch([p]).rows
    expect(row!.prsOpened).toBe(1)
    expect(row!.prNumbers).toEqual([42])
  })
})

describe('prWorkIn', () => {
  it('counts gh pr create and collects numbers from one command', () => {
    expect(prWorkIn('gh pr create --fill && gh pr view 9')).toEqual({ created: 1, numbers: [9] })
    expect(prWorkIn('git status')).toBeUndefined()
  })
})

describe('prNumbersIn', () => {
  it('reads gh pr arguments and pull URLs but ignores plain numbers', () => {
    expect(prNumbersIn('gh pr merge #7 --squash')).toEqual([7])
    expect(prNumbersIn('gh pr checkout https://github.com/o/r/pull/12')).toEqual([12])
    expect(prNumbersIn('echo 5; gh pr list')).toEqual([])
  })
})
