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
