import { describe, it, expect } from 'vitest'
import { normalizeClaudeHookPayload, projectIdFromCwd } from './normalize.js'
import { MAX_FIELD_BYTES } from './types.js'

const FROZEN = () => new Date('2026-04-27T12:00:00Z')

describe('projectIdFromCwd', () => {
  it("encodes '/' as '-' to match Claude Code's projects/ layout", () => {
    expect(projectIdFromCwd('/Users/david/foo')).toBe('-Users-david-foo')
  })

  it('handles empty string', () => {
    expect(projectIdFromCwd('')).toBe('')
  })
})

describe('normalizeClaudeHookPayload', () => {
  it('returns null for an unknown event name', () => {
    expect(normalizeClaudeHookPayload('Bogus', { session_id: 'x' }, FROZEN)).toBeNull()
  })

  it('produces a SessionStart event with cwd, projectId, sessionSource', () => {
    const event = normalizeClaudeHookPayload(
      'SessionStart',
      { session_id: 'sess-1', cwd: '/Users/david/foo', source: 'startup', transcript_path: '/tmp/t' },
      FROZEN,
    )
    expect(event).not.toBeNull()
    expect(event!.hookType).toBe('SessionStart')
    expect(event!.sessionId).toBe('sess-1')
    expect(event!.projectId).toBe('-Users-david-foo')
    expect(event!.cwd).toBe('/Users/david/foo')
    expect(event!.sessionSource).toBe('startup')
    expect(event!.ts).toBe('2026-04-27T12:00:00.000Z')
  })

  it('captures tool_name and tool_input on PreToolUse', () => {
    const event = normalizeClaudeHookPayload(
      'PreToolUse',
      {
        session_id: 'sess-1',
        cwd: '/Users/david/foo',
        tool_name: 'Read',
        tool_input: { file_path: '/etc/hosts' },
        tool_use_id: 'tu-42',
      },
      FROZEN,
    )
    expect(event!.toolName).toBe('Read')
    expect(event!.toolInput).toBe(JSON.stringify({ file_path: '/etc/hosts' }))
    expect(event!.toolUseId).toBe('tu-42')
    expect(event!.toolOutput).toBeUndefined()
  })

  it('captures tool_response on PostToolUse', () => {
    const event = normalizeClaudeHookPayload(
      'PostToolUse',
      {
        session_id: 'sess-1',
        cwd: '/Users/david/foo',
        tool_name: 'Read',
        tool_input: { file_path: '/etc/hosts' },
        tool_response: 'localhost\n127.0.0.1',
        tool_use_id: 'tu-42',
      },
      FROZEN,
    )
    expect(event!.toolName).toBe('Read')
    expect(event!.toolInput).toBe(JSON.stringify({ file_path: '/etc/hosts' }))
    expect(event!.toolOutput).toBe('localhost\n127.0.0.1')
  })

  it('truncates oversized fields to MAX_FIELD_BYTES', () => {
    const big = 'x'.repeat(MAX_FIELD_BYTES * 2)
    const event = normalizeClaudeHookPayload(
      'PostToolUse',
      { session_id: 's', cwd: '/c', tool_response: big },
      FROZEN,
    )
    expect(event!.toolOutput!.length).toBeLessThan(big.length)
    expect(event!.toolOutput!.endsWith('…[truncated]')).toBe(true)
  })

  it('strips ANSI escapes from tool_response (phase-2 carry)', () => {
    const event = normalizeClaudeHookPayload(
      'PostToolUse',
      { session_id: 's', cwd: '/c', tool_response: '\x1b[31merror\x1b[0m' },
      FROZEN,
    )
    expect(event!.toolOutput).toBe('error')
  })

  it('captures usage tokens when present', () => {
    const event = normalizeClaudeHookPayload(
      'PostToolUse',
      {
        session_id: 's',
        cwd: '/c',
        tool_name: 'X',
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
      },
      FROZEN,
    )
    expect(event!.tokens).toEqual({ input: 100, output: 50, cacheRead: 10, cacheWrite: 5 })
  })

  it('captures Stop event with no tool fields', () => {
    const event = normalizeClaudeHookPayload(
      'Stop',
      { session_id: 's', cwd: '/c', stop_hook_active: true },
      FROZEN,
    )
    expect(event!.hookType).toBe('Stop')
    expect(event!.toolName).toBeUndefined()
    expect(event!.toolInput).toBeUndefined()
    expect(event!.toolOutput).toBeUndefined()
  })

  it('captures UserPromptSubmit prompt (truncated + ANSI-stripped)', () => {
    const event = normalizeClaudeHookPayload(
      'UserPromptSubmit',
      { session_id: 's', cwd: '/c', prompt: '\x1b[31mhello\x1b[0m' },
      FROZEN,
    )
    expect(event!.prompt).toBe('hello')
  })

  it('handles empty payload defensively (no session_id, no cwd)', () => {
    const event = normalizeClaudeHookPayload('PreToolUse', {}, FROZEN)
    expect(event).not.toBeNull()
    expect(event!.sessionId).toBe('')
    expect(event!.projectId).toBe('')
    expect(event!.cwd).toBe('')
  })
})

describe('normalizeClaudeHookPayload: failures, durations and subagents', () => {
  // Shapes from the Claude Code hooks reference (code.claude.com/docs/en/hooks).
  const failure = {
    session_id: 'abc123', transcript_path: '/t.jsonl', cwd: '/Users/x/app', permission_mode: 'default',
    hook_event_name: 'PostToolUseFailure', tool_name: 'Bash',
    tool_input: { command: 'npm test', description: 'Run test suite' }, tool_use_id: 'toolu_01ABC',
    error: "Exit code 1\nError: Cannot find module 'express'", is_interrupt: false, duration_ms: 4187,
  }

  it('records PostToolUseFailure as an errored PostToolUse with the error text and duration', () => {
    const event = normalizeClaudeHookPayload('PostToolUseFailure', failure, FROZEN)!
    expect(event.hookType).toBe('PostToolUse')
    expect(event.isError).toBe(true)
    expect(event.toolName).toBe('Bash')
    expect(event.toolUseId).toBe('toolu_01ABC')
    expect(event.toolOutput).toContain('Cannot find module')
    expect(event.toolOutputBytes).toBe(Buffer.byteLength(failure.error, 'utf8'))
    expect(event.durationMs).toBe(4187)
  })

  it('keeps duration_ms from a successful PostToolUse and leaves isError unset', () => {
    const event = normalizeClaudeHookPayload('PostToolUse', { ...failure, hook_event_name: 'PostToolUse', error: undefined, tool_response: { stdout: 'ok' }, duration_ms: 12 }, FROZEN)!
    expect(event.durationMs).toBe(12)
    expect(event.isError).toBeUndefined()
  })

  it('ignores a negative or non-numeric duration_ms', () => {
    expect(normalizeClaudeHookPayload('PostToolUseFailure', { ...failure, duration_ms: -1 }, FROZEN)!.durationMs).toBeUndefined()
    expect(normalizeClaudeHookPayload('PostToolUseFailure', { ...failure, duration_ms: '5' }, FROZEN)!.durationMs).toBeUndefined()
  })

  it('marks a hook fired inside a subagent with its agent id', () => {
    const event = normalizeClaudeHookPayload('PreToolUse', { ...failure, hook_event_name: 'PreToolUse', agent_id: 'agent-def456', agent_type: 'Explore' }, FROZEN)!
    expect(event.agentId).toBe('agent-def456')
    expect(event.isSidechain).toBe(true)
  })
})

describe('normalizeClaudeHookPayload: lifecycle events', () => {
  const common = { session_id: 'sess-1', cwd: '/Users/david/foo', transcript_path: '/tmp/t.jsonl', permission_mode: 'default' }

  it('SubagentStart and SubagentStop carry the agent id, type and the last message, in the subagent lane', () => {
    const start = normalizeClaudeHookPayload('SubagentStart', { ...common, hook_event_name: 'SubagentStart', agent_id: 'agent-1', agent_type: 'Explore' }, FROZEN)!
    expect(start).toMatchObject({ hookType: 'SubagentStart', agentId: 'agent-1', agentType: 'Explore', isSidechain: true })
    const stop = normalizeClaudeHookPayload('SubagentStop', {
      ...common, agent_id: 'agent-1', agent_type: 'Explore', stop_hook_active: false,
      agent_transcript_path: '/tmp/a.jsonl', last_assistant_message: 'Found 3 issues', background_tasks: [{ id: 'x' }],
    }, FROZEN)!
    expect(stop).toMatchObject({ hookType: 'SubagentStop', agentId: 'agent-1', agentType: 'Explore', detail: 'Found 3 issues' })
    // Paths and task lists are not stored.
    expect(JSON.stringify(stop)).not.toContain('/tmp/a.jsonl')
    expect(JSON.stringify(stop)).not.toContain('background')
  })

  it('PreCompact and PostCompact record the trigger, the instructions and the summary', () => {
    expect(normalizeClaudeHookPayload('PreCompact', { ...common, trigger: 'manual', custom_instructions: 'keep the API notes' }, FROZEN))
      .toMatchObject({ hookType: 'PreCompact', reason: 'manual', detail: 'keep the API notes' })
    const auto = normalizeClaudeHookPayload('PreCompact', { ...common, trigger: 'auto', custom_instructions: null }, FROZEN)!
    expect(auto.reason).toBe('auto')
    expect(auto.detail).toBeUndefined()
    expect(normalizeClaudeHookPayload('PostCompact', { ...common, trigger: 'auto', compact_summary: 'x'.repeat(MAX_FIELD_BYTES + 10) }, FROZEN)!.detail)
      .toMatch(/…\[truncated\]$/)
  })

  it('StopFailure is an errored stop with the error type and its details', () => {
    expect(normalizeClaudeHookPayload('StopFailure', {
      ...common, error: 'rate_limit', error_details: '429 Too Many Requests', last_assistant_message: 'API Error: Rate limit reached',
    }, FROZEN)).toMatchObject({ hookType: 'StopFailure', reason: 'rate_limit', detail: '429 Too Many Requests', isError: true })
    // No details: the rendered error text; no error type at all: unknown.
    expect(normalizeClaudeHookPayload('StopFailure', { ...common, last_assistant_message: 'API Error: Overloaded' }, FROZEN))
      .toMatchObject({ reason: 'unknown', detail: 'API Error: Overloaded', isError: true })
  })

  it('SessionEnd records the reason, Notification the type and the message', () => {
    expect(normalizeClaudeHookPayload('SessionEnd', { ...common, reason: 'prompt_input_exit' }, FROZEN))
      .toMatchObject({ hookType: 'SessionEnd', reason: 'prompt_input_exit' })
    expect(normalizeClaudeHookPayload('Notification', { ...common, message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' }, FROZEN))
      .toMatchObject({ hookType: 'Notification', reason: 'permission_prompt', detail: 'Claude needs your permission to use Bash' })
    expect(normalizeClaudeHookPayload('Notification', { ...common, title: 'my-mod', message: 'done', notification_type: 'plugin_notification' }, FROZEN)!.detail)
      .toBe('my-mod: done')
  })

  it('ignores wrong-typed lifecycle fields', () => {
    const e = normalizeClaudeHookPayload('SessionEnd', { ...common, reason: 42 }, FROZEN)!
    expect(e.reason).toBeUndefined()
    const n = normalizeClaudeHookPayload('SubagentStart', { ...common, agent_type: { x: 1 } }, FROZEN)!
    expect(n.agentType).toBeUndefined()
  })
})
