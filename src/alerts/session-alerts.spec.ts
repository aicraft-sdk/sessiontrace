import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

const DIR = join(tmpdir(), `st-session-alerts-${Date.now()}`)
process.env['TOKENTRACKER_CONFIG_DIR'] = DIR

vi.mock('./notify.js', async (orig) => ({ ...(await orig<typeof import('./notify.js')>()), dispatchAlert: vi.fn().mockResolvedValue(undefined) }))

import { dispatchAlert, describeAlert } from './notify.js'
import { evaluateAlerts, SESSION_EVAL_MIN_MS } from './check.js'
import { computeSessionMetrics, type SessionMetricDeps } from './session-metrics.js'
import { loadHistory, recordFired, HISTORY_LIMIT } from './history.js'
import { addAlert, saveAlerts } from './rules.js'
import type { TimelineEvent } from '../timeline/types.js'

const dispatch = dispatchAlert as ReturnType<typeof vi.fn>
const T0 = Date.parse('2026-12-10T10:00:00Z')

function pre(i: number, sec: number): TimelineEvent {
  return { ts: new Date(T0 + sec * 1000).toISOString(), sessionId: 's1', projectId: 'p', cwd: '/p', hookType: 'PreToolUse', toolName: 'Bash', toolInput: '{"command":"pnpm test"}', toolUseId: `t${i}` }
}
const LOOP = [pre(1, 0), pre(2, 5), pre(3, 10), pre(4, 15), pre(5, 20)]
const mDeps = (cost = 3, events: TimelineEvent[] = LOOP): SessionMetricDeps => ({
  events: async () => events,
  cost: async () => ({ costMap: new Map(), source: 'transcript', totalUSD: cost }),
})

beforeEach(async () => { vi.clearAllMocks(); await rm(DIR, { recursive: true, force: true }); await mkdir(DIR, { recursive: true }) })
afterEach(async () => { await rm(DIR, { recursive: true, force: true }) })

describe('computeSessionMetrics', () => {
  it('reads session cost and counts retry-loop calls, only for the metrics asked', async () => {
    const both = await computeSessionMetrics('s1', new Set(['session_cost', 'retry_loop']), mDeps(2.5))
    expect(both.get('session_cost')).toBe(2.5)
    expect(both.get('retry_loop')).toBeGreaterThan(0)
    const cost = vi.fn(async () => ({ costMap: new Map(), source: 'none' as const, totalUSD: 0 }))
    const only = await computeSessionMetrics('s1', new Set(['retry_loop']), { events: async () => LOOP, cost })
    expect([...only.keys()]).toEqual(['retry_loop'])
    expect(cost).not.toHaveBeenCalled()
    expect((await computeSessionMetrics('s1', new Set(['spend_24h']), mDeps())).size).toBe(0)
  })

  it('a quiet session has no retry loops', async () => {
    const calm = [pre(1, 0), { ...pre(2, 200), toolInput: '{"command":"ls"}' }]
    expect((await computeSessionMetrics('s1', new Set(['retry_loop']), mDeps(0, calm))).get('retry_loop')).toBe(0)
  })
})

describe('evaluateAlerts for a session', () => {
  it('fires session_cost from the real session cost, records history and cools down per session', async () => {
    const rule = addAlert({ name: 'big', condition: { metric: 'session_cost', op: '>', threshold: 2 }, notify: 'log', cooldownMins: 60 })
    let now = T0
    await evaluateAlerts({ sessionId: 's1' }, { sessionMetrics: mDeps(3), now: () => now })
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ id: rule.id }), 3, 's1')
    expect(loadHistory()[0]).toMatchObject({ ruleId: rule.id, metric: 'session_cost', value: 3, sessionId: 's1' })
    // same session, later than the throttle but inside the cooldown: quiet
    now += SESSION_EVAL_MIN_MS + 1
    await evaluateAlerts({ sessionId: 's1' }, { sessionMetrics: mDeps(4), now: () => now })
    expect(dispatch).toHaveBeenCalledTimes(1)
    // another session has its own cooldown
    await evaluateAlerts({ sessionId: 's2' }, { sessionMetrics: mDeps(4), now: () => now })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('fires retry_loop above the limit and not at or below it', async () => {
    addAlert({ name: 'loop', condition: { metric: 'retry_loop', op: '>', threshold: 0 }, notify: 'log', cooldownMins: 0 })
    await evaluateAlerts({ sessionId: 's1' }, { sessionMetrics: mDeps(0, [pre(1, 0)]), now: () => T0 })
    expect(dispatch).not.toHaveBeenCalled()
    await evaluateAlerts({ sessionId: 's1' }, { sessionMetrics: mDeps(0, LOOP), now: () => T0 + SESSION_EVAL_MIN_MS + 1 })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('reads a session at most once per throttle window', async () => {
    addAlert({ name: 'big', condition: { metric: 'session_cost', op: '>', threshold: 100 }, notify: 'log', cooldownMins: 0 })
    const events = vi.fn(async () => LOOP)
    const deps = { sessionMetrics: { events, cost: mDeps().cost }, now: () => T0 }
    await evaluateAlerts({ sessionId: 's1' }, deps)
    await evaluateAlerts({ sessionId: 's1' }, deps)
    expect(events).toHaveBeenCalledTimes(1)
  })

  it('never throws when the session cannot be read', async () => {
    saveAlerts([])
    addAlert({ name: 'big', condition: { metric: 'session_cost', op: '>', threshold: 1 }, notify: 'log', cooldownMins: 0 })
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    await expect(evaluateAlerts({ sessionId: 's1' }, { sessionMetrics: { events: async () => { throw new Error('boom') }, cost: mDeps().cost }, now: () => T0 })).resolves.toBeUndefined()
    err.mockRestore()
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe('history and messages', () => {
  it('keeps the newest entries first and caps the list', () => {
    const e = (i: number) => ({ ts: `2026-12-10T10:${String(i % 60).padStart(2, '0')}:00Z`, ruleId: `r${i}`, name: 'n', metric: 'session_cost' as const, value: i, threshold: 1 })
    recordFired([e(1), e(2)])
    expect(loadHistory().map((x) => x.ruleId)).toEqual(['r2', 'r1'])
    recordFired(Array.from({ length: HISTORY_LIMIT + 10 }, (_, i) => e(i + 10)))
    expect(loadHistory()).toHaveLength(HISTORY_LIMIT)
  })

  it('describes each metric in its own unit', () => {
    const rule = (metric: 'retry_loop' | 'session_cost') => ({ id: 'a', name: 'n', cooldownMins: 1, notify: 'log' as const, condition: { metric, op: '>' as const, threshold: 2 } })
    expect(describeAlert(rule('retry_loop'), 5, 'abcdefgh1234')).toBe('5 tool calls stuck in retry loops in session efgh1234 (limit 2)')
    expect(describeAlert(rule('session_cost'), 3.5)).toBe('session_cost = $3.5000 exceeds threshold $2')
  })
})
