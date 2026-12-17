import { describe, it, expect } from 'vitest'
import { compareSessions, compareSequences, CompareInputError, COMPARE_MAX_STEPS, type CompareDeps } from './compare-sessions.js'
import type { SessionCost } from './session-cost.js'
import type { TimelineEvent } from './types.js'
import { formatComparison } from '../commands/timeline.js'

const T0 = Date.parse('2026-12-10T10:00:00Z')
let n = 0
function ev(sessionId: string, min: number, o: Partial<TimelineEvent> & { hookType: TimelineEvent['hookType'] }): TimelineEvent {
  return { ts: new Date(T0 + min * 60_000).toISOString(), sessionId, projectId: 'p', cwd: '/code/app', toolUseId: `t${++n}`, ...o }
}
const post = (s: string, min: number, tool: string, isError = false) => ev(s, min, { hookType: 'PostToolUse', toolName: tool, toolInput: '{}', toolOutput: 'ok', isError })

const A = [ev('a', 0, { hookType: 'UserPromptSubmit', prompt: 'go' }), post('a', 1, 'Read'), post('a', 2, 'Edit'), post('a', 3, 'Bash', true), post('a', 4, 'Bash')]
const B = [ev('b', 0, { hookType: 'UserPromptSubmit', prompt: 'go' }), post('b', 1, 'Read'), post('b', 2, 'Grep'), post('b', 3, 'Edit'), ev('b', 9, { hookType: 'PreCompact' })]

function cost(total: number, source: SessionCost['source'] = 'transcript'): SessionCost {
  return { costMap: new Map([['t', { toolUseId: 't', costUSD: total, tokensIn: 100, tokensOut: 20, cacheRead: 0, cacheWrite: 0, model: 'm' } as never]]), source, totalUSD: total }
}
const deps = (over: Partial<CompareDeps> = {}): CompareDeps => ({
  events: async (id) => (id === 'a' ? A : id === 'b' ? B : []),
  cost: async (id) => (id === 'a' ? cost(1.5) : cost(0.25, 'hooks')),
  ...over,
})

describe('compareSessions', () => {
  it('computes per-session stats side by side', async () => {
    const r = await compareSessions(deps(), 'a', 'b')
    expect(r.a).toMatchObject({ sessionId: 'a', provider: 'claude', project: '/code/app', toolCalls: 4, errors: 1, prompts: 1, costUSD: 1.5, costSource: 'transcript', tokensIn: 100, durationMs: 4 * 60_000 })
    expect(r.a.tools).toEqual({ Read: { calls: 1, errors: 0 }, Edit: { calls: 1, errors: 0 }, Bash: { calls: 2, errors: 1 } })
    expect(r.b).toMatchObject({ toolCalls: 3, errors: 0, compactions: 1, costUSD: 0.25, costSource: 'hooks' })
  })

  it('aligns the tool sequences and lists the steps only one side made', async () => {
    const r = await compareSessions(deps(), 'a', 'b')
    expect(r.steps).toEqual({ shared: 2, onlyA: 2, onlyB: 1 })
    expect(r.sequence.map((x) => `${x.a ?? '-'}/${x.b ?? '-'}/${x.same}`)).toEqual(['Read/Read/true', '-/Grep/false', 'Edit/Edit/true', 'Bash/-/false', 'Bash/-/false'])
  })

  it('rejects the same session twice and a session with no events', async () => {
    await expect(compareSessions(deps(), 'a', 'a')).rejects.toThrow(CompareInputError)
    await expect(compareSessions(deps(), 'a', 'zzz')).rejects.toThrow(/zzz has no recorded events/)
  })

  it('compares long sessions by totals only', () => {
    const long = Array.from({ length: COMPARE_MAX_STEPS + 1 }, (_, i) => post('x', i, 'Read'))
    const r = compareSequences(long, A)
    expect(r.steps.skipped).toMatch(/totals only/)
    expect(r.sequence).toEqual([])
  })

  it('prints a table for the CLI', async () => {
    const out = formatComparison(await compareSessions(deps(), 'a', 'b'))
    expect(out).toContain('$1.50')
    expect(out).toContain('$0.25 (est.)')
    expect(out).toContain('2 shared, 2 only in A, 1 only in B')
  })
})
