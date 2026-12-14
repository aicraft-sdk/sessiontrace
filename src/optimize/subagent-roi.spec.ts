/**
 * Tests for subagent ROI heuristic computation.
 * Pure function — no DB needed; all events are plain fixture objects.
 *
 * TDD: tests written before implementation (Phase 10).
 */
import { describe, it, expect } from 'vitest'
import { computeSubagentRoi } from './subagent-roi.js'
import type { SubagentRoiRow } from './subagent-roi.js'
import type { TimelineEvent } from '../timeline/types.js'

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeEvent(overrides: Partial<TimelineEvent> & { ts: string }): TimelineEvent {
  return {
    sessionId: 'sess-1',
    projectId: 'proj-1',
    cwd: '/proj',
    hookType: 'PreToolUse',
    ...overrides,
  }
}

// Main agent agentId pattern: just the sessionId
const MAIN_AGENT_ID = 'sess-1'
// Subagent agentId pattern: <sessionId>/subagents/<agentId>
const SUB_AGENT_ID = 'sess-1/subagents/agent-abc'
// Nested subagent: depth 2
const NESTED_AGENT_ID = 'sess-1/subagents/agent-abc/subagents/agent-xyz'

// ---------------------------------------------------------------------------
// Test 1: empty events → empty rows
// ---------------------------------------------------------------------------
describe('computeSubagentRoi', () => {
  it('returns empty array for empty events list', () => {
    const result = computeSubagentRoi([], new Map())
    expect(result).toEqual([])
  })

  // -------------------------------------------------------------------------
  // Test 2: single Task spawn with no next parent event → outcomeUsed: false
  // -------------------------------------------------------------------------
  it('marks outcomeUsed:false when no next parent event follows spawn', () => {
    const events: TimelineEvent[] = [
      makeEvent({
        ts: '2024-01-01T00:00:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-1',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
        toolInput: JSON.stringify({ prompt: 'Do some work' }),
      }),
      // Child event under subagent
      makeEvent({
        ts: '2024-01-01T00:00:01.000Z',
        hookType: 'PreToolUse',
        toolName: 'Read',
        toolUseId: 'child-read-1',
        agentId: SUB_AGENT_ID,
        sessionId: 'sess-1',
      }),
      // Child final output
      makeEvent({
        ts: '2024-01-01T00:00:02.000Z',
        hookType: 'PostToolUse',
        toolName: 'Read',
        toolUseId: 'child-read-1',
        agentId: SUB_AGENT_ID,
        sessionId: 'sess-1',
        toolOutput: 'result content from subagent here',
      }),
      // No parent event follows — spawn is the last main-agent event
    ]

    const costMap = new Map<string, number>([
      ['child-read-1', 0.01],
    ])

    const result = computeSubagentRoi(events, costMap)
    expect(result).toHaveLength(1)
    const row = result[0] as SubagentRoiRow
    expect(row.taskNodeId).toBe('spawn-1')
    expect(row.outcomeUsed).toBe(false)
    expect(row.costUSD).toBe(0.01)
    expect(row.depth).toBe(0) // main-level spawn (0 '/subagents/' in MAIN_AGENT_ID)
  })

  // -------------------------------------------------------------------------
  // Test 3: next parent event has overlapping content → outcomeUsed: true
  // -------------------------------------------------------------------------
  it('marks outcomeUsed:true when next parent event toolInput overlaps subagent last output', () => {
    const lastOutput = 'The final answer is 42 and this is unique content xyz'
    const events: TimelineEvent[] = [
      makeEvent({
        ts: '2024-01-01T00:00:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-2',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
        toolInput: JSON.stringify({ prompt: 'Find answer' }),
      }),
      // Subagent child
      makeEvent({
        ts: '2024-01-01T00:00:01.000Z',
        hookType: 'PostToolUse',
        toolName: 'Bash',
        toolUseId: 'child-bash-1',
        agentId: SUB_AGENT_ID,
        sessionId: 'sess-1',
        toolOutput: lastOutput,
      }),
      // Next parent event that includes overlap of subagent output (first 200 chars)
      makeEvent({
        ts: '2024-01-01T00:00:05.000Z',
        hookType: 'PreToolUse',
        toolName: 'Edit',
        toolUseId: 'parent-next-1',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
        toolInput: 'I will use: ' + lastOutput.slice(0, 200) + ' in my next step',
      }),
    ]

    const costMap = new Map<string, number>([
      ['child-bash-1', 0.02],
    ])

    const result = computeSubagentRoi(events, costMap)
    expect(result).toHaveLength(1)
    expect(result[0]?.outcomeUsed).toBe(true)
  })

  // -------------------------------------------------------------------------
  // Test 4: multiple tasks sorted by costUSD descending
  // -------------------------------------------------------------------------
  it('sorts rows by costUSD descending', () => {
    const events: TimelineEvent[] = [
      // Task A: cheap
      makeEvent({
        ts: '2024-01-01T00:00:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-A',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
      }),
      makeEvent({
        ts: '2024-01-01T00:00:01.000Z',
        hookType: 'PreToolUse',
        toolName: 'Read',
        toolUseId: 'child-A',
        agentId: 'sess-1/subagents/agent-A',
        sessionId: 'sess-1',
      }),
      // Task B: expensive
      makeEvent({
        ts: '2024-01-01T00:01:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-B',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
      }),
      makeEvent({
        ts: '2024-01-01T00:01:01.000Z',
        hookType: 'PreToolUse',
        toolName: 'Bash',
        toolUseId: 'child-B',
        agentId: 'sess-1/subagents/agent-B',
        sessionId: 'sess-1',
      }),
    ]

    const costMap = new Map<string, number>([
      ['child-A', 0.01],
      ['child-B', 0.99],
    ])

    const result = computeSubagentRoi(events, costMap)
    expect(result).toHaveLength(2)
    expect(result[0]?.taskNodeId).toBe('spawn-B')
    expect(result[0]?.costUSD).toBe(0.99)
    expect(result[1]?.taskNodeId).toBe('spawn-A')
    expect(result[1]?.costUSD).toBe(0.01)
  })

  // -------------------------------------------------------------------------
  // Test 5: top-10 cap — 11 tasks → only 10 returned
  // -------------------------------------------------------------------------
  it('caps result at 10 rows even with 11 Task spawns', () => {
    const events: TimelineEvent[] = []
    const costMap = new Map<string, number>()

    for (let i = 0; i < 11; i++) {
      const spawnId = `spawn-${i}`
      const childId = `child-${i}`
      const subId = `sess-1/subagents/agent-${i}`
      events.push(makeEvent({
        ts: `2024-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: spawnId,
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
      }))
      events.push(makeEvent({
        ts: `2024-01-01T00:${String(i).padStart(2, '0')}:01.000Z`,
        hookType: 'PreToolUse',
        toolName: 'Read',
        toolUseId: childId,
        agentId: subId,
        sessionId: 'sess-1',
      }))
      costMap.set(childId, (i + 1) * 0.01)
    }

    const result = computeSubagentRoi(events, costMap)
    expect(result).toHaveLength(10)
  })

  // -------------------------------------------------------------------------
  // Test 6: depth computation — nested subagent has depth > 0
  // -------------------------------------------------------------------------
  it('computes depth correctly: main-level spawn has depth 0, nested spawn has depth 1', () => {
    const events: TimelineEvent[] = [
      // Main-level spawn (depth 0 — agentId = sessionId, no '/subagents/')
      makeEvent({
        ts: '2024-01-01T00:00:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-main',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
      }),
      makeEvent({
        ts: '2024-01-01T00:00:01.000Z',
        hookType: 'PreToolUse',
        toolName: 'Read',
        toolUseId: 'child-main',
        agentId: SUB_AGENT_ID,
        sessionId: 'sess-1',
      }),
      // Nested spawn — from within a subagent (depth 1 — agentId has 1 '/subagents/')
      makeEvent({
        ts: '2024-01-01T00:01:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-nested',
        agentId: SUB_AGENT_ID,
        sessionId: 'sess-1',
      }),
      makeEvent({
        ts: '2024-01-01T00:01:01.000Z',
        hookType: 'PreToolUse',
        toolName: 'Bash',
        toolUseId: 'child-nested',
        agentId: NESTED_AGENT_ID,
        sessionId: 'sess-1',
      }),
    ]

    const costMap = new Map<string, number>([
      ['child-main', 0.05],
      ['child-nested', 0.03],
    ])

    const result = computeSubagentRoi(events, costMap)
    // Both spawns returned, sorted by cost desc
    expect(result).toHaveLength(2)
    const mainRow = result.find((r) => r.taskNodeId === 'spawn-main')
    const nestedRow = result.find((r) => r.taskNodeId === 'spawn-nested')
    expect(mainRow?.depth).toBe(0)
    expect(nestedRow?.depth).toBe(1)
  })

  // -------------------------------------------------------------------------
  // Test 7 (M2): nextParentEvent must only match PreToolUse, not PostToolUse
  // A PostToolUse next-parent event should NOT trigger outcomeUsed: true
  // because PostToolUse has toolOutput, not toolInput — wrong direction.
  // -------------------------------------------------------------------------
  it('M2: does not set outcomeUsed when next parent event is PostToolUse even if output overlaps', () => {
    const lastOutput = 'The unique subagent output string that is longer than 20 chars'
    const events: TimelineEvent[] = [
      makeEvent({
        ts: '2024-01-01T00:00:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-m2',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
        toolInput: JSON.stringify({ prompt: 'Do work' }),
      }),
      // Subagent last output
      makeEvent({
        ts: '2024-01-01T00:00:01.000Z',
        hookType: 'PostToolUse',
        toolName: 'Bash',
        toolUseId: 'child-m2',
        agentId: SUB_AGENT_ID,
        sessionId: 'sess-1',
        toolOutput: lastOutput,
      }),
      // Next parent event is PostToolUse (not PreToolUse) — wrong direction
      // Its toolOutput happens to contain the subagent output, but that doesn't mean ROI.
      // The filter must exclude PostToolUse from nextParentEvent candidates.
      makeEvent({
        ts: '2024-01-01T00:00:05.000Z',
        hookType: 'PostToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-m2',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
        toolOutput: 'wrapper output containing: ' + lastOutput,
      }),
    ]

    const costMap = new Map<string, number>([['child-m2', 0.01]])
    const result = computeSubagentRoi(events, costMap)
    expect(result).toHaveLength(1)
    // With the bug (PostToolUse accepted): outcomeUsed would be true because
    // nextParentEvent.toolInput ?? nextParentEvent.toolOutput resolves to
    // the PostToolUse's toolOutput which contains the snippet.
    // With the fix (PreToolUse only): no nextParentEvent found → outcomeUsed: false
    expect(result[0]?.outcomeUsed).toBe(false)
  })

  // -------------------------------------------------------------------------
  // Test 8 (M3a): short snippets (< 20 chars) must not trigger outcomeUsed
  // -------------------------------------------------------------------------
  it('M3a: short subagent output (< 20 chars) does not produce false-positive outcomeUsed', () => {
    // Short outputs like "OK", "true", "null", "1" should not match
    const shortOutput = 'OK'
    const events: TimelineEvent[] = [
      makeEvent({
        ts: '2024-01-01T00:00:00.000Z',
        hookType: 'PreToolUse',
        toolName: 'Task',
        toolUseId: 'spawn-m3a',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
        toolInput: JSON.stringify({ prompt: 'Check status' }),
      }),
      makeEvent({
        ts: '2024-01-01T00:00:01.000Z',
        hookType: 'PostToolUse',
        toolName: 'Bash',
        toolUseId: 'child-m3a',
        agentId: SUB_AGENT_ID,
        sessionId: 'sess-1',
        toolOutput: shortOutput,
      }),
      // Next parent event: its toolInput contains 'OK' trivially
      makeEvent({
        ts: '2024-01-01T00:00:05.000Z',
        hookType: 'PreToolUse',
        toolName: 'Write',
        toolUseId: 'parent-next-m3a',
        agentId: MAIN_AGENT_ID,
        sessionId: 'sess-1',
        toolInput: 'Everything is OK, proceeding to write file',
      }),
    ]

    const costMap = new Map<string, number>([['child-m3a', 0.01]])
    const result = computeSubagentRoi(events, costMap)
    expect(result).toHaveLength(1)
    // snippet = 'OK'.slice(0, 200) = 'OK' (length 2 < MIN_SNIPPET_LEN=20)
    // Must NOT produce outcomeUsed: true despite 'OK' appearing in parent toolInput
    expect(result[0]?.outcomeUsed).toBe(false)
  })
})
