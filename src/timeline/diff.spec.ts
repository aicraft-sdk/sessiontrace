/**
 * Tests for LCS-based session diff.
 * Pure Node environment — no browser DOM.
 * Phase 12: Replay + session diff
 */
import { describe, it, expect } from 'vitest'
import { diffSessions, TIMELINE_DIFF_JS } from './diff.js'
import type { TimelineEvent } from './types.js'

function makeEvent(toolName: string, overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    ts: new Date().toISOString(),
    sessionId: 'sess-a',
    projectId: 'proj-1',
    cwd: '/tmp/proj',
    hookType: 'PreToolUse',
    toolName,
    ...overrides,
  }
}

describe('diffSessions', () => {
  it('identical sequences produce zero onlyA and zero onlyB', () => {
    const eventsA = [
      makeEvent('Read'),
      makeEvent('Edit'),
      makeEvent('Bash'),
    ]
    const eventsB = [
      makeEvent('Read', { sessionId: 'sess-b' }),
      makeEvent('Edit', { sessionId: 'sess-b' }),
      makeEvent('Bash', { sessionId: 'sess-b' }),
    ]
    const result = diffSessions(eventsA, eventsB)
    expect(result.onlyA).toHaveLength(0)
    expect(result.onlyB).toHaveLength(0)
    expect(result.both).toHaveLength(3)
  })

  it('disjoint sequences produce zero both entries', () => {
    const eventsA = [makeEvent('Read'), makeEvent('Write')]
    const eventsB = [makeEvent('Bash', { sessionId: 'sess-b' }), makeEvent('Grep', { sessionId: 'sess-b' })]
    const result = diffSessions(eventsA, eventsB)
    expect(result.both).toHaveLength(0)
    expect(result.onlyA).toHaveLength(2)
    expect(result.onlyB).toHaveLength(2)
  })

  it('partial overlap produces correct split', () => {
    // A: Read, Edit, Bash, Write
    // B: Read, Grep, Bash, Glob
    // LCS over tool names: Read, Bash (length 2)
    const eventsA = [
      makeEvent('Read'),
      makeEvent('Edit'),
      makeEvent('Bash'),
      makeEvent('Write'),
    ]
    const eventsB = [
      makeEvent('Read', { sessionId: 'sess-b' }),
      makeEvent('Grep', { sessionId: 'sess-b' }),
      makeEvent('Bash', { sessionId: 'sess-b' }),
      makeEvent('Glob', { sessionId: 'sess-b' }),
    ]
    const result = diffSessions(eventsA, eventsB)
    // both = Read + Bash (the LCS)
    expect(result.both).toHaveLength(2)
    // onlyA = Edit + Write
    expect(result.onlyA).toHaveLength(2)
    expect(result.onlyA.map(e => e.toolName)).toEqual(expect.arrayContaining(['Edit', 'Write']))
    // onlyB = Grep + Glob
    expect(result.onlyB).toHaveLength(2)
    expect(result.onlyB.map(e => e.toolName)).toEqual(expect.arrayContaining(['Grep', 'Glob']))
  })

  it('empty A produces all events in onlyB', () => {
    const eventsA: TimelineEvent[] = []
    const eventsB = [makeEvent('Read', { sessionId: 'sess-b' }), makeEvent('Edit', { sessionId: 'sess-b' })]
    const result = diffSessions(eventsA, eventsB)
    expect(result.both).toHaveLength(0)
    expect(result.onlyA).toHaveLength(0)
    expect(result.onlyB).toHaveLength(2)
  })

  it('empty B produces all events in onlyA', () => {
    const eventsA = [makeEvent('Read'), makeEvent('Write')]
    const eventsB: TimelineEvent[] = []
    const result = diffSessions(eventsA, eventsB)
    expect(result.both).toHaveLength(0)
    expect(result.onlyA).toHaveLength(2)
    expect(result.onlyB).toHaveLength(0)
  })

  it('both empty returns empty result', () => {
    const result = diffSessions([], [])
    expect(result.both).toHaveLength(0)
    expect(result.onlyA).toHaveLength(0)
    expect(result.onlyB).toHaveLength(0)
  })

  it('result.both is array of pairs [eventA, eventB]', () => {
    const eventsA = [makeEvent('Read'), makeEvent('Bash')]
    const eventsB = [makeEvent('Read', { sessionId: 'sess-b' }), makeEvent('Bash', { sessionId: 'sess-b' })]
    const result = diffSessions(eventsA, eventsB)
    expect(result.both).toHaveLength(2)
    // Each item in both is a [TimelineEvent, TimelineEvent] pair
    for (const pair of result.both) {
      expect(pair).toHaveLength(2)
      expect(pair[0].sessionId).toBe('sess-a')
      expect(pair[1].sessionId).toBe('sess-b')
    }
  })

  it('non-tool events (SessionStart, Stop) are included in LCS', () => {
    // hookType-only events still participate in the diff
    const eventsA = [
      { ...makeEvent(''), hookType: 'SessionStart' as const, toolName: undefined },
      makeEvent('Read'),
    ]
    const eventsB = [
      { ...makeEvent('', { sessionId: 'sess-b' }), hookType: 'SessionStart' as const, toolName: undefined },
      makeEvent('Read', { sessionId: 'sess-b' }),
    ]
    const result = diffSessions(eventsA, eventsB)
    // Both SessionStart and Read are common
    expect(result.both).toHaveLength(2)
    expect(result.onlyA).toHaveLength(0)
    expect(result.onlyB).toHaveLength(0)
  })

  // M3 regression: IIFE eventKey must use explicit null check (matches ?? semantics),
  // NOT logical OR (||) which would also fall back on empty string ''.
  // Verify the IIFE string does not contain the buggy 'e.toolName||e.hookType' pattern.
  it('TIMELINE_DIFF_JS IIFE does not use logical-OR for eventKey (M3 fix)', () => {
    // The IIFE must use '!=null' check, not '||', so toolName='' keys on '' not hookType
    expect(TIMELINE_DIFF_JS).not.toContain('e.toolName||e.hookType')
    expect(TIMELINE_DIFF_JS).toContain('e.toolName!=null')
  })

  // M3 regression: eventKey uses nullish coalescing (??) not logical OR (||).
  // An event with toolName='' (empty string) must use toolName ('') as the key,
  // NOT fall back to hookType. This matches ?? semantics exactly.
  it('eventKey uses toolName even when empty string (nullish coalescing, not logical OR)', () => {
    // Two sessions where toolName is '' — both should key on '' (not hookType)
    // so they match each other and end up in "both".
    const eventsA = [
      { ...makeEvent('', { hookType: 'PreToolUse' as const }), toolName: '' },
    ]
    const eventsB = [
      { ...makeEvent('', { hookType: 'PostToolUse' as const, sessionId: 'sess-b' }), toolName: '' },
    ]
    const result = diffSessions(eventsA, eventsB)
    // Both have toolName='' → same key '' → matched as "both"
    // If || were used: key would be 'PreToolUse' vs 'PostToolUse' → no match
    expect(result.both).toHaveLength(1)
    expect(result.onlyA).toHaveLength(0)
    expect(result.onlyB).toHaveLength(0)
  })

  // H1 regression: size guard threshold is 5_000_000 (product of event counts).
  // The pure diffSessions function itself has no guard — the guard lives in
  // server.ts /api/diff before calling diffSessions. This test documents the
  // boundary: sessions with product <= 5_000_000 events are eligible for diff.
  it('empty inputs are always eligible for diff (product guard baseline)', () => {
    // 0 * N = 0, well under 5_000_000
    const result = diffSessions([], [makeEvent('Read'), makeEvent('Bash')])
    expect(result.both).toHaveLength(0)
    expect(result.onlyA).toHaveLength(0)
    expect(result.onlyB).toHaveLength(2)
  })
})
