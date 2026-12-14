import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { buildCraftflowFixtureTree } from '../__fixtures__/craftflow-metrics/build-tree.js'
import { collectCraftflowMetrics } from './collector.js'
import { computeJsonOnlyMetrics, computeWorkflowMetrics, countInvalidFields, detectExplicitHost, hostOfEventLog, hostOfJsonOnly } from './metrics.js'
import type { EventRow, WorkflowMetrics } from './types.js'

let tree: { root: string; cleanup(): void }
let byId: Record<string, WorkflowMetrics>

beforeAll(async () => {
  tree = buildCraftflowFixtureTree()
  const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
  byId = Object.fromEntries(r.workflows.map((w) => [w.workflowUuid, w]))
})
afterAll(() => tree.cleanup())

const compute = (events: EventRow[]): WorkflowMetrics => computeWorkflowMetrics('w', 'p', ['p'], events, 0, 'claude-code', 'inferred')

describe('workflow metrics on the fixture', () => {
  it('rework rate = issues/(clean+issues)', () => {
    expect(byId['wf1']).toMatchObject({ cleanPassCount: 1, issuesFoundCount: 1, reworkRate: 0.5 })
    expect(byId['wf2']).toMatchObject({ cleanPassCount: 1, issuesFoundCount: 1, reworkRate: 0.5 })
    expect(byId['wf7']).toMatchObject({ cleanPassCount: 1, issuesFoundCount: 0, reworkRate: 0 })
  })

  it('null rework when no signals', () => {
    expect(byId['wf6']?.reworkRate).toBeNull()
    expect(byId['wf3']?.reworkRate).toBeNull()
  })

  it('phase seconds pair by phase and agent, first start first', () => {
    expect(byId['wf1']?.phaseSeconds).toEqual({ p1: 80, p2: 90 })
    expect(byId['wf1']?.agentInvocations).toEqual({ builder: 2, reviewer: 2 })
    expect(byId['wf1']?.agentInvocationTotal).toBe(4)
    // wf2: builder 60 s + reviewer 50 s in p2; the second builder completion has no start left and is ignored.
    expect(byId['wf2']?.phaseSeconds).toEqual({ p1: 30, p2: 110 })
  })

  it('counts remediations, stop failures, parse errors and durations', () => {
    expect(byId['wf1']).toMatchObject({ remediationCount: 1, stopFailureCount: 0, durationSeconds: 600, workflowType: 'BUILD', eventCount: 11 })
    expect(byId['wf2']).toMatchObject({ remediationCount: 0, stopFailureCount: 1, parseErrors: 2, durationSeconds: 300, workflowType: 'DEBUG' })
  })

  it('json-only host cursor with marker else unknown', () => {
    expect(byId['wf3']).toMatchObject({ hostGuess: 'cursor', hostSource: 'inferred', hasEventLog: false, durationSeconds: 1800, workflowType: 'BUILD', eventCount: 0 })
    expect(byId['wf4']).toMatchObject({ hostGuess: 'unknown', hostSource: 'inferred', hasEventLog: false, durationSeconds: 600, workflowType: 'PLAN' })
  })

  it('explicit host wins', () => {
    expect(byId['wf1']).toMatchObject({ hostGuess: 'cursor', hostSource: 'explicit' })
    expect(byId['wf6']).toMatchObject({ hostGuess: 'claude-code', hostSource: 'explicit' })
  })

  it('an event log without a (valid) host falls back to claude-code, inferred', () => {
    expect(byId['wf2']).toMatchObject({ hostGuess: 'claude-code', hostSource: 'inferred' })
    expect(byId['wf7']).toMatchObject({ hostGuess: 'claude-code', hostSource: 'inferred' }) // host "bogus-host" is not valid
  })

  it('an artifact next to an event log is ignored', () => {
    expect(byId['wf1']?.workflowType).toBe('BUILD') // not IGNORED_DUPLICATE
  })
})

describe('host inference order: explicit > marker > unknown', () => {
  it('only a workflow_started event can carry the explicit host', () => {
    expect(detectExplicitHost([{ event: 'agent_started', host: 'cursor' }])).toBeNull()
    expect(detectExplicitHost([{ event: 'workflow_started', host: 'cursor' }])).toBe('cursor')
    expect(detectExplicitHost([{ event: 'workflow_started', host: 'unknown' }])).toBeNull()
    expect(detectExplicitHost([{ event: 'workflow_started', host: 7 } as unknown as EventRow])).toBeNull()
  })

  it('hostOfEventLog and hostOfJsonOnly', () => {
    expect(hostOfEventLog([{ event: 'workflow_started', host: 'cursor' }])).toEqual({ hostGuess: 'cursor', hostSource: 'explicit' })
    expect(hostOfEventLog([])).toEqual({ hostGuess: 'claude-code', hostSource: 'inferred' })
    expect(hostOfJsonOnly(true)).toBe('cursor')
    expect(hostOfJsonOnly(false)).toBe('unknown')
  })
})

describe('computeWorkflowMetrics edge cases', () => {
  it('no events: unknown type, no duration, no rework', () => {
    expect(compute([])).toMatchObject({ workflowType: 'unknown', durationSeconds: null, reworkRate: null, eventCount: 0, startTs: null, endTs: null })
  })

  it('end before start gives no duration', () => {
    const m = compute([
      { event: 'workflow_started', ts: '2026-09-01T10:00:00Z', phase: 'BUILD' },
      { event: 'workflow_completed', ts: '2026-09-01T09:00:00Z' },
    ])
    expect(m.durationSeconds).toBeNull()
  })

  it('the latest of workflow_completed and memory_finalized ends the workflow, the earliest start starts it', () => {
    const m = compute([
      { event: 'workflow_started', ts: '2026-09-01T10:05:00Z', phase: 'BUILD' },
      { event: 'workflow_started', ts: '2026-09-01T10:00:00Z', phase: 'DEBUG' },
      { event: 'workflow_completed', ts: '2026-09-01T10:10:00Z' },
      { event: 'memory_finalized', ts: '2026-09-01T10:30:00Z' },
    ])
    expect(m.durationSeconds).toBe(1800)
    expect(m.workflowType).toBe('DEBUG')
  })

  it('decisions are case-insensitive and trimmed; unknown ones are ignored', () => {
    const m = compute([{ decision: ' pass ' }, { decision: 'fail' }, { decision: 'MAYBE' }])
    expect(m).toMatchObject({ cleanPassCount: 1, issuesFoundCount: 1, reworkRate: 0.5 })
  })

  it('phase seconds pair FIFO: a completion closes the earliest open start of its phase and agent', () => {
    const m = compute([
      { event: 'agent_started', phase: 'p', agent: 'a', ts: '2026-09-01T10:00:00Z' },
      { event: 'agent_started', phase: 'p', agent: 'a', ts: '2026-09-01T10:00:30Z' },
      { event: 'agent_completed', phase: 'p', agent: 'a', ts: '2026-09-01T10:01:00Z' },
    ])
    expect(m.phaseSeconds).toEqual({ p: 60 })
  })

  it('an event without agent or phase is counted under unknown', () => {
    expect(compute([{ event: 'agent_started' }]).agentInvocations).toEqual({ unknown: 1 })
  })

  it('computeJsonOnlyMetrics without dates has no duration and type unknown', () => {
    expect(computeJsonOnlyMetrics('w', 'p', ['p'], {}, 'unknown')).toMatchObject({ durationSeconds: null, workflowType: 'unknown', startTs: null, endTs: null })
  })
})

describe('special names count as plain names (own properties only)', () => {
  const NAMES = ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf']
  const events = (): EventRow[] => NAMES.flatMap((n, i) => [
    { event: 'agent_started', phase: n, agent: n, ts: `2026-09-01T10:0${i}:00Z` },
    { event: 'agent_completed', phase: n, agent: n, ts: `2026-09-01T10:0${i}:30Z`, decision: 'PASS' },
  ])

  it('agentInvocations and phaseSeconds hold every special name once', () => {
    const m = compute(events())
    expect(Object.keys(m.agentInvocations).sort()).toEqual([...NAMES].sort())
    expect(Object.keys(m.phaseSeconds).sort()).toEqual([...NAMES].sort())
    for (const n of NAMES) {
      expect(Object.getOwnPropertyDescriptor(m.agentInvocations, n)?.value, n).toBe(1)
      expect(Object.getOwnPropertyDescriptor(m.phaseSeconds, n)?.value, n).toBe(30)
    }
    expect(m.agentInvocationTotal).toBe(5)
  })

  it('they survive a JSON round trip as own properties', () => {
    const back = JSON.parse(JSON.stringify(compute(events()))) as WorkflowMetrics
    expect(Object.keys(back.agentInvocations).sort()).toEqual([...NAMES].sort())
    expect(Object.getOwnPropertyDescriptor(back.phaseSeconds, '__proto__')?.value).toBe(30)
  })
})

describe('invalid field types are normalized, never fatal', () => {
  const bad = [
    { event: 'workflow_started', phase: 7, ts: 5 },
    { event: 'agent_started', agent: 5, phase: {}, decision: 5, ts: '2026-09-01T10:00:00Z' },
    { event: 'agent_completed', agent: ['x'], phase: null, decision: { a: 1 }, ts: '2026-09-01T10:00:30Z' },
    { event: 7, decision: true },
  ] as unknown as EventRow[]

  it('keeps the workflow and normalizes non-string phase, agent, decision and ts', () => {
    const m = compute(bad)
    expect(m).toMatchObject({ workflowType: 'unknown', eventCount: 4, cleanPassCount: 0, issuesFoundCount: 0, reworkRate: null, startTs: null })
    expect(m.agentInvocations).toEqual({ unknown: 1 })
    expect(m.phaseSeconds).toEqual({ unknown: 30 })
  })

  it('countInvalidFields counts events with a present non-string field; null and missing are fine', () => {
    expect(countInvalidFields(bad)).toBe(4)
    expect(countInvalidFields([{ decision: null }, { phase: undefined }, { event: 'x', agent: 'a' }] as unknown as EventRow[])).toBe(0)
  })
})
