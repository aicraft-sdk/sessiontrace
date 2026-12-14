/**
 * Tests for anomaly detectors.
 * Node-environment only — no browser DOM, no vitest browser mode.
 * Follows the cost-attribution.test.ts pattern with makePreToolUse / makePostToolUse helpers.
 */
import { describe, it, expect } from 'vitest'
import {
  detectAnomalies,
  TIMELINE_ANOMALIES_JS,
  type Anomaly,
  type AnomalyType,
} from './anomalies.js'
import type { TimelineEvent } from './types.js'

// ---------------------------------------------------------------------------
// Test fixture builders
// ---------------------------------------------------------------------------
function makePreToolUse(overrides: Record<string, unknown> = {}): TimelineEvent {
  return {
    ts: '2024-01-01T00:00:00.000Z',
    sessionId: 'sess1',
    projectId: 'proj1',
    cwd: '/proj',
    hookType: 'PreToolUse',
    toolName: 'Bash',
    toolUseId: 'tu-1',
    uuid: 'uuid-1',
    ...overrides,
  } as TimelineEvent
}

function makePostToolUse(overrides: Record<string, unknown> = {}): TimelineEvent {
  return {
    ts: '2024-01-01T00:00:01.000Z',
    sessionId: 'sess1',
    projectId: 'proj1',
    cwd: '/proj',
    hookType: 'PostToolUse',
    toolName: 'Bash',
    toolUseId: 'tu-1',
    uuid: 'uuid-2',
    ...overrides,
  } as TimelineEvent
}

// ---------------------------------------------------------------------------
// slow_bash
// ---------------------------------------------------------------------------
describe('detectAnomalies - slow_bash', () => {
  it('detects slow_bash when durationMs > 30000', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-slow', toolName: 'Bash' }),
      makePostToolUse({
        toolUseId: 'tu-slow', toolName: 'Bash',
        durationMs: 31000,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'slow_bash' && a.nodeId === 'tu-slow')).toBe(true)
  })

  it('does not detect slow_bash when durationMs <= 30000', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-fast', toolName: 'Bash' }),
      makePostToolUse({
        toolUseId: 'tu-fast', toolName: 'Bash',
        durationMs: 30000,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'slow_bash')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// error_tool
// ---------------------------------------------------------------------------
describe('detectAnomalies - error_tool', () => {
  it('detects error_tool when PostToolUse has is_error=true', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-err' }),
      makePostToolUse({
        toolUseId: 'tu-err',
        isError: true,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'error_tool' && a.nodeId === 'tu-err')).toBe(true)
  })

  it('does not detect error_tool when is_error=false', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-ok' }),
      makePostToolUse({
        toolUseId: 'tu-ok',
        isError: false,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'error_tool')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// retry_loop
// ---------------------------------------------------------------------------
describe('detectAnomalies - retry_loop', () => {
  it('detects retry_loop when same tool+input appears 3+ times within 60s', () => {
    const toolInput = JSON.stringify({ command: 'ls -la' })
    const base = '2024-01-01T00:00:00.000Z'
    const events = [
      makePreToolUse({ toolUseId: 'tu-r1', toolName: 'Bash', toolInput, ts: '2024-01-01T00:00:00.000Z' }),
      makePreToolUse({ toolUseId: 'tu-r2', toolName: 'Bash', toolInput, ts: '2024-01-01T00:00:10.000Z' }),
      makePreToolUse({ toolUseId: 'tu-r3', toolName: 'Bash', toolInput, ts: '2024-01-01T00:00:20.000Z' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'retry_loop')).toBe(true)
  })

  it('does not detect retry_loop for only 2 occurrences', () => {
    const toolInput = JSON.stringify({ command: 'ls -la' })
    const events = [
      makePreToolUse({ toolUseId: 'tu-r1', toolName: 'Bash', toolInput, ts: '2024-01-01T00:00:00.000Z' }),
      makePreToolUse({ toolUseId: 'tu-r2', toolName: 'Bash', toolInput, ts: '2024-01-01T00:00:10.000Z' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'retry_loop')).toBe(false)
  })

  it('does not detect retry_loop when same tool but different input', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-r1', toolName: 'Bash', toolInput: JSON.stringify({ command: 'ls' }), ts: '2024-01-01T00:00:00.000Z' }),
      makePreToolUse({ toolUseId: 'tu-r2', toolName: 'Bash', toolInput: JSON.stringify({ command: 'pwd' }), ts: '2024-01-01T00:00:10.000Z' }),
      makePreToolUse({ toolUseId: 'tu-r3', toolName: 'Bash', toolInput: JSON.stringify({ command: 'cat file' }), ts: '2024-01-01T00:00:20.000Z' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'retry_loop')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// deep_subagent
// ---------------------------------------------------------------------------
describe('detectAnomalies - deep_subagent', () => {
  it('detects deep_subagent when agentId depth > 3', () => {
    // depth 4: sessionId/subagents/id1/subagents/id2/subagents/id3/subagents/id4
    const agentId = 'sess1/subagents/a/subagents/b/subagents/c/subagents/d'
    const events = [
      makePreToolUse({ toolUseId: 'tu-deep', agentId, ts: '2024-01-01T00:00:00.000Z' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'deep_subagent' && a.nodeId === 'tu-deep')).toBe(true)
  })

  it('does not detect deep_subagent at depth 3', () => {
    // depth 3: sessionId/subagents/id1/subagents/id2/subagents/id3
    const agentId = 'sess1/subagents/a/subagents/b/subagents/c'
    const events = [
      makePreToolUse({ toolUseId: 'tu-d3', agentId, ts: '2024-01-01T00:00:00.000Z' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'deep_subagent')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// silent_failure
// ---------------------------------------------------------------------------
describe('detectAnomalies - silent_failure', () => {
  it('detects silent_failure for Bash exit 0 + stderr containing ENOENT', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-sf', toolName: 'Bash' }),
      makePostToolUse({
        toolUseId: 'tu-sf',
        toolName: 'Bash',
        isError: false,
        toolOutput: JSON.stringify({ stderr: 'ENOENT: no such file or directory', exitCode: 0 }),
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'silent_failure' && a.nodeId === 'tu-sf')).toBe(true)
  })

  it('does not detect silent_failure when is_error=true (that is error_tool instead)', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-ef', toolName: 'Bash' }),
      makePostToolUse({
        toolUseId: 'tu-ef',
        toolName: 'Bash',
        isError: true,
        toolOutput: JSON.stringify({ stderr: 'ENOENT: no such file', exitCode: 1 }),
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    // silent_failure not triggered because is_error=true → error_tool covers it
    expect(anomalies.some(a => a.type === 'silent_failure')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// expensive_tool
// ---------------------------------------------------------------------------
describe('detectAnomalies - expensive_tool', () => {
  it('detects expensive_tool when costUSD > 0.10 in costMap', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-exp' }),
    ]
    const costMap = new Map([['tu-exp', { costUSD: 0.15 }]])
    const anomalies = detectAnomalies(events, costMap)
    expect(anomalies.some(a => a.type === 'expensive_tool' && a.nodeId === 'tu-exp')).toBe(true)
  })

  it('does not detect expensive_tool when costUSD <= 0.10', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-cheap' }),
    ]
    const costMap = new Map([['tu-cheap', { costUSD: 0.10 }]])
    const anomalies = detectAnomalies(events, costMap)
    expect(anomalies.some(a => a.type === 'expensive_tool')).toBe(false)
  })

  it('does not detect expensive_tool when no costMap provided', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-noCost' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'expensive_tool')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// mega_output
// ---------------------------------------------------------------------------
describe('detectAnomalies - mega_output', () => {
  it('detects mega_output when tool_output_bytes > 51200', () => {
    const events = [
      makePostToolUse({
        toolUseId: 'tu-mega',
        toolOutputBytes: 51201,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'mega_output' && a.nodeId === 'tu-mega')).toBe(true)
  })

  it('does not detect mega_output when tool_output_bytes <= 51200', () => {
    const events = [
      makePostToolUse({
        toolUseId: 'tu-small',
        toolOutputBytes: 51200,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'mega_output')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------
describe('detectAnomalies - edge cases', () => {
  it('returns empty array for empty events', () => {
    expect(detectAnomalies([])).toEqual([])
  })

  it('returns empty array for empty events with a costMap', () => {
    expect(detectAnomalies([], new Map())).toEqual([])
  })

  it('allows multiple anomalies on the same nodeId', () => {
    // slow_bash + (hypothetically) error_tool on same node
    const events = [
      makePreToolUse({ toolUseId: 'tu-multi', toolName: 'Bash' }),
      makePostToolUse({
        toolUseId: 'tu-multi',
        toolName: 'Bash',
        isError: true,
        durationMs: 35000,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    const forNode = anomalies.filter(a => a.nodeId === 'tu-multi')
    expect(forNode.length).toBeGreaterThanOrEqual(2)
    const types = forNode.map(a => a.type)
    expect(types).toContain('slow_bash')
    expect(types).toContain('error_tool')
  })

  it('each anomaly has a non-empty hint string', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-hint', toolName: 'Bash' }),
      makePostToolUse({
        toolUseId: 'tu-hint',
        toolName: 'Bash',
        isError: true,
        durationMs: 35000,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    for (const a of anomalies) {
      expect(a.hint).toBeTruthy()
      expect(typeof a.hint).toBe('string')
      expect(a.hint.length).toBeGreaterThan(0)
    }
  })
})

// ---------------------------------------------------------------------------
// retry_loop boundary tests (MEDIUM-1)
// ---------------------------------------------------------------------------
describe('detectAnomalies - retry_loop boundary', () => {
  it('retry_loop: 3 events at 0/30s/60s boundary should detect (inclusive window)', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-b1', toolName: 'Bash', toolInput: JSON.stringify({ command: 'echo hi' }), ts: '2026-04-28T10:00:00.000Z' }),
      makePreToolUse({ toolUseId: 'tu-b2', toolName: 'Bash', toolInput: JSON.stringify({ command: 'echo hi' }), ts: '2026-04-28T10:00:30.000Z' }),
      makePreToolUse({ toolUseId: 'tu-b3', toolName: 'Bash', toolInput: JSON.stringify({ command: 'echo hi' }), ts: '2026-04-28T10:01:00.000Z' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'retry_loop')).toBe(true)
  })

  it('retry_loop: 3 events at 0/30s/61s should NOT detect (outside window)', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-c1', toolName: 'Bash', toolInput: JSON.stringify({ command: 'echo hi' }), ts: '2026-04-28T10:00:00.000Z' }),
      makePreToolUse({ toolUseId: 'tu-c2', toolName: 'Bash', toolInput: JSON.stringify({ command: 'echo hi' }), ts: '2026-04-28T10:00:30.000Z' }),
      makePreToolUse({ toolUseId: 'tu-c3', toolName: 'Bash', toolInput: JSON.stringify({ command: 'echo hi' }), ts: '2026-04-28T10:01:01.000Z' }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'retry_loop')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// slow_bash: Bash-tool-only guard (HIGH-3)
// ---------------------------------------------------------------------------
describe('detectAnomalies - slow_bash Bash guard', () => {
  it('does not detect slow_bash for non-Bash tools (e.g. Read)', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-read-slow', toolName: 'Read' }),
      makePostToolUse({
        toolUseId: 'tu-read-slow',
        toolName: 'Read',
        durationMs: 35000,
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'slow_bash')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// silent_failure: Bash-tool-only guard (HIGH-4)
// ---------------------------------------------------------------------------
describe('detectAnomalies - silent_failure Bash guard', () => {
  it('does not detect silent_failure for non-Bash tools (Read routinely output "not found")', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-read-sf', toolName: 'Read' }),
      makePostToolUse({
        toolUseId: 'tu-read-sf',
        toolName: 'Read',
        isError: false,
        toolOutput: 'ENOENT: no such file or directory',
        ts: '2024-01-01T00:00:01.000Z',
      }),
    ]
    const anomalies = detectAnomalies(events)
    expect(anomalies.some(a => a.type === 'silent_failure')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// TIMELINE_ANOMALIES_JS export sanity check
// ---------------------------------------------------------------------------
describe('TIMELINE_ANOMALIES_JS', () => {
  it('is a non-empty string', () => {
    expect(typeof TIMELINE_ANOMALIES_JS).toBe('string')
    expect(TIMELINE_ANOMALIES_JS.length).toBeGreaterThan(0)
  })

  it('contains key function names', () => {
    expect(TIMELINE_ANOMALIES_JS).toContain('applyAnomalyOverlay')
    expect(TIMELINE_ANOMALIES_JS).toContain('loadAnomalyData')
    expect(TIMELINE_ANOMALIES_JS).toContain('wireAnomalyControls')
    expect(TIMELINE_ANOMALIES_JS).toContain('renderAnomalyPanel')
  })
})
