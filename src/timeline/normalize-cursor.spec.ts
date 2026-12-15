import { describe, it, expect } from 'vitest'
import { normalizeCursorHookPayload, cursorSessionId, CURSOR_HOOK_EVENTS } from './normalize-cursor.js'
import { MAX_FIELD_BYTES } from './types.js'

const FROZEN = () => new Date('2026-12-14T12:00:00Z')

// The fields every Cursor hook payload carries, including ones we must never store.
const common = {
  conversation_id: 'conv-123',
  generation_id: 'gen-9',
  hook_event_name: 'x',
  workspace_roots: ['/Users/dev/proj'],
  user_email: 'someone@example.com',
  cursor_version: '1.7.0',
  model: 'claude-4-sonnet',
}

describe('cursorSessionId', () => {
  it('prefixes the conversation id with cursor-', () => {
    expect(cursorSessionId('abc-DEF_1')).toBe('cursor-abc-DEF_1')
  })

  it('replaces characters the server session validator rejects', () => {
    expect(cursorSessionId('a b/c.d:é')).toBe('cursor-a_b_c_d__')
    expect(cursorSessionId('a b/c.d:é')).toMatch(/^[a-zA-Z0-9_-]{1,128}$/)
  })

  it('truncates so the whole id fits the 128-char server limit', () => {
    const id = cursorSessionId('x'.repeat(500))
    expect(id.length).toBe(128)
    expect(id.startsWith('cursor-')).toBe(true)
  })

  it('falls back to cursor-unknown when the conversation id is missing or empty', () => {
    expect(cursorSessionId('')).toBe('cursor-unknown')
    expect(cursorSessionId(undefined)).toBe('cursor-unknown')
    expect(cursorSessionId(42)).toBe('cursor-unknown')
  })
})

describe('normalizeCursorHookPayload', () => {
  it('exposes exactly the observe-only events', () => {
    expect([...CURSOR_HOOK_EVENTS]).toEqual(['beforeSubmitPrompt', 'afterShellExecution', 'afterMCPExecution', 'afterFileEdit', 'stop'])
  })

  it('returns null for an unknown or permission-gated event', () => {
    expect(normalizeCursorHookPayload('beforeShellExecution', common, FROZEN)).toBeNull()
    expect(normalizeCursorHookPayload('PreToolUse', common, FROZEN)).toBeNull()
  })

  it('maps beforeSubmitPrompt to UserPromptSubmit with the prompt and workspace cwd', () => {
    const e = normalizeCursorHookPayload('beforeSubmitPrompt', { ...common, prompt: '\u001b[31mfix it\u001b[0m', attachments: [] }, FROZEN)!
    expect(e).toEqual({
      ts: '2026-12-14T12:00:00.000Z',
      sessionId: 'cursor-conv-123',
      projectId: '-Users-dev-proj',
      cwd: '/Users/dev/proj',
      hookType: 'UserPromptSubmit',
      prompt: 'fix it',
    })
  })

  it('maps afterShellExecution to a Bash PostToolUse with output, raw bytes and duration', () => {
    const output = 'y'.repeat(MAX_FIELD_BYTES + 10)
    const e = normalizeCursorHookPayload('afterShellExecution', { ...common, command: 'ls -la', output, duration: 1234 }, FROZEN)!
    expect(e.hookType).toBe('PostToolUse')
    expect(e.toolName).toBe('Bash')
    expect(e.toolInput).toBe('ls -la')
    expect(e.toolOutput!.endsWith('…[truncated]')).toBe(true)
    expect(e.toolOutputBytes).toBe(MAX_FIELD_BYTES + 10)
    expect(e.durationMs).toBe(1234)
    expect(e.toolUseId).toMatch(/^gen-9-[0-9a-f]{8}$/)
  })

  it('accepts stdout and duration_ms as alternate shell field names', () => {
    const e = normalizeCursorHookPayload('afterShellExecution', { ...common, command: 'pwd', stdout: '/x', duration_ms: 5 }, FROZEN)!
    expect(e.toolOutput).toBe('/x')
    expect(e.toolOutputBytes).toBe(2)
    expect(e.durationMs).toBe(5)
  })

  it('gives two tool calls of the same generation distinct toolUseIds', () => {
    const a = normalizeCursorHookPayload('afterShellExecution', { ...common, command: 'ls' }, FROZEN)!
    const b = normalizeCursorHookPayload('afterShellExecution', { ...common, command: 'pwd' }, FROZEN)!
    expect(a.toolUseId).not.toBe(b.toolUseId)
  })

  it('maps afterMCPExecution to an mcp__cursor__<tool> PostToolUse', () => {
    const e = normalizeCursorHookPayload('afterMCPExecution', { ...common, tool_name: 'search', tool_input: { q: 'a' }, result_json: '{"hits":1}', duration: 7 }, FROZEN)!
    expect(e.hookType).toBe('PostToolUse')
    expect(e.toolName).toBe('mcp__cursor__search')
    expect(e.toolInput).toBe('{"q":"a"}')
    expect(e.toolOutput).toBe('{"hits":1}')
    expect(e.toolOutputBytes).toBe(10)
    expect(e.durationMs).toBe(7)
  })

  it('uses the MCP server name when the payload carries one and reads result/tool_output', () => {
    const a = normalizeCursorHookPayload('afterMCPExecution', { ...common, server: 'github', tool_name: 'get_issue', result: { ok: true } }, FROZEN)!
    expect(a.toolName).toBe('mcp__github__get_issue')
    expect(a.toolOutput).toBe('{"ok":true}')
    const b = normalizeCursorHookPayload('afterMCPExecution', { ...common, tool_name: 't', tool_output: 'out' }, FROZEN)!
    expect(b.toolOutput).toBe('out')
  })

  it('maps afterFileEdit to an Edit PostToolUse with the path and edit count, never the edit bodies', () => {
    const e = normalizeCursorHookPayload('afterFileEdit', {
      ...common,
      file_path: '/Users/dev/proj/a.ts',
      edits: [{ old_string: 'SECRET_OLD', new_string: 'SECRET_NEW' }, { old_string: 'x', new_string: 'y' }],
    }, FROZEN)!
    expect(e.hookType).toBe('PostToolUse')
    expect(e.toolName).toBe('Edit')
    expect(JSON.parse(e.toolInput!)).toEqual({ file_path: '/Users/dev/proj/a.ts', edits: 2 })
    expect(e.toolOutput).toBeUndefined()
    expect(JSON.stringify(e)).not.toContain('SECRET_')
  })

  it('maps stop to Stop', () => {
    const e = normalizeCursorHookPayload('stop', { ...common, status: 'completed', loop_count: 0 }, FROZEN)!
    expect(e).toEqual({
      ts: '2026-12-14T12:00:00.000Z',
      sessionId: 'cursor-conv-123',
      projectId: '-Users-dev-proj',
      cwd: '/Users/dev/proj',
      hookType: 'Stop',
    })
  })

  it('never stores user_email, model or cursor_version for any event', () => {
    for (const ev of CURSOR_HOOK_EVENTS) {
      const e = normalizeCursorHookPayload(ev, { ...common, prompt: 'p', command: 'c', tool_name: 't', file_path: '/f' }, FROZEN)!
      const s = JSON.stringify(e)
      expect(s).not.toContain('someone@example.com')
      expect(s).not.toContain('claude-4-sonnet')
      expect(s).not.toContain('1.7.0')
    }
  })

  it('falls back to payload.cwd, then empty, when workspace_roots is absent or not a string list', () => {
    const a = normalizeCursorHookPayload('stop', { conversation_id: 'c', workspace_roots: [42], cwd: '/from/cwd' }, FROZEN)!
    expect(a.cwd).toBe('/from/cwd')
    expect(a.projectId).toBe('-from-cwd')
    const b = normalizeCursorHookPayload('stop', { conversation_id: 'c' }, FROZEN)!
    expect(b.cwd).toBe('')
    expect(b.projectId).toBe('')
  })

  it('handles a non-object payload as an empty one', () => {
    const e = normalizeCursorHookPayload('stop', 'garbage', FROZEN)!
    expect(e.sessionId).toBe('cursor-unknown')
    expect(e.hookType).toBe('Stop')
  })
})

describe('normalizeCursorHookPayload: Cursor cloud agents (postToolUse)', () => {
  it('records an MCP call as an mcp__cursor__ tool, without the redacted output', () => {
    const e = normalizeCursorHookPayload('postToolUse', {
      ...common, tool_name: 'MCP:search_issues', tool_input: { q: 'bug' }, tool_output: '{"redacted":true}', duration: 120,
    }, FROZEN)!
    expect(e).toMatchObject({ hookType: 'PostToolUse', toolName: 'mcp__cursor__search_issues', durationMs: 120, sessionId: 'cursor-conv-123' })
    expect(e.toolInput).toContain('bug')
    expect(e.toolOutput).toBeUndefined()
    expect(e.isError).toBeUndefined()
  })

  it('marks a redacted output that says isError as an error', () => {
    const e = normalizeCursorHookPayload('postToolUse', { ...common, tool_name: 'MCP:x', tool_output: { redacted: true, isError: true } }, FROZEN)!
    expect(e.isError).toBe(true)
  })

  it('keeps a real output from an MCP server that runs in the VM', () => {
    const e = normalizeCursorHookPayload('postToolUse', { ...common, tool_name: 'MCP:read', tool_output: '{"content":"hello"}' }, FROZEN)!
    expect(e.toolOutput).toContain('hello')
  })

  it('ignores non-MCP tools, which afterShellExecution and afterFileEdit already record', () => {
    expect(normalizeCursorHookPayload('postToolUse', { ...common, tool_name: 'Shell', tool_output: '{}' }, FROZEN)).toBeNull()
    expect(normalizeCursorHookPayload('postToolUse', { ...common, tool_name: 'Write' }, FROZEN)).toBeNull()
    expect(normalizeCursorHookPayload('postToolUse', common, FROZEN)).toBeNull()
  })
})
