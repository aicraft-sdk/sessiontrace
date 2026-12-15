import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { synthesizeSessionFile, synthesizeClaudeTimeline } from './synthesize.js'

let root: string
const ORIG_CLAUDE_CONFIG_DIR = process.env['CLAUDE_CONFIG_DIR']

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'synth-test-'))
  process.env['CLAUDE_CONFIG_DIR'] = root
})

afterEach(() => {
  if (ORIG_CLAUDE_CONFIG_DIR === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = ORIG_CLAUDE_CONFIG_DIR
  rmSync(root, { recursive: true, force: true })
})

function writeSession(projectDir: string, sessionId: string, lines: object[]): string {
  const dir = join(root, 'projects', projectDir)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId}.jsonl`)
  writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  return file
}

describe('synthesizeSessionFile', () => {
  it('emits one PreToolUse per tool_use block in an assistant message', async () => {
    const file = writeSession('-Users-foo-proj', 's1', [
      {
        type: 'assistant',
        timestamp: '2026-04-27T10:00:00Z',
        sessionId: 's1',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/etc/hosts' } },
            { type: 'tool_use', id: 'tu-2', name: 'Grep', input: { pattern: 'foo' } },
          ],
        },
      },
    ])
    const events = await synthesizeSessionFile(file, '-Users-foo-proj')
    expect(events).toHaveLength(2)
    expect(events[0]!.hookType).toBe('PreToolUse')
    expect(events[0]!.toolName).toBe('Read')
    expect(events[0]!.toolUseId).toBe('tu-1')
    expect(events[0]!.projectId).toBe('-Users-foo-proj')
    expect(events[0]!.cwd).toBe('/Users/foo/proj')
    expect(events[1]!.toolName).toBe('Grep')
  })

  it('emits PostToolUse from tool_result content blocks (which arrive in user-role messages)', async () => {
    const file = writeSession('-Users-foo-proj', 's1', [
      {
        type: 'user',
        timestamp: '2026-04-27T10:00:01Z',
        sessionId: 's1',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: '127.0.0.1\tlocalhost' },
          ],
        },
      },
    ])
    const events = await synthesizeSessionFile(file, '-Users-foo-proj')
    expect(events).toHaveLength(1)
    expect(events[0]!.hookType).toBe('PostToolUse')
    expect(events[0]!.toolUseId).toBe('tu-1')
    expect(events[0]!.toolOutput).toBe('127.0.0.1\tlocalhost')
  })

  it('emits UserPromptSubmit for plain user messages (no tool_result)', async () => {
    const file = writeSession('-Users-foo-proj', 's1', [
      {
        type: 'user',
        timestamp: '2026-04-27T10:00:02Z',
        sessionId: 's1',
        message: { role: 'user', content: 'do the thing' },
      },
    ])
    const events = await synthesizeSessionFile(file, '-Users-foo-proj')
    expect(events).toHaveLength(1)
    expect(events[0]!.hookType).toBe('UserPromptSubmit')
    expect(events[0]!.prompt).toBe('do the thing')
  })

  it('skips lines with no timestamp (cannot be placed on the timeline)', async () => {
    const file = writeSession('-Users-foo-proj', 's1', [
      { type: 'assistant', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }] } },
      { type: 'assistant', timestamp: '2026-04-27T10:00:00Z', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'y', name: 'Grep', input: {} }] } },
    ])
    const events = await synthesizeSessionFile(file, '-Users-foo-proj')
    expect(events).toHaveLength(1)
    expect(events[0]!.toolName).toBe('Grep')
  })

  it('skips malformed JSONL lines without crashing', async () => {
    const dir = join(root, 'projects', '-p')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'mixed.jsonl')
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'assistant', timestamp: '2026-04-27T10:00:00Z', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }] } }),
        '{ broken',
        '',
        JSON.stringify({ type: 'assistant', timestamp: '2026-04-27T10:00:01Z', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'y', name: 'Grep', input: {} }] } }),
      ].join('\n') + '\n',
    )
    const events = await synthesizeSessionFile(file, '-p')
    expect(events).toHaveLength(2)
  })
})

describe('synthesizeClaudeTimeline', () => {
  it('returns [] when no projects directory exists', async () => {
    // The mkdtemp dir exists but has no projects/ subdirectory.
    expect(await synthesizeClaudeTimeline()).toEqual([])
  })

  it('walks every project directory and emits sorted events', async () => {
    writeSession('-proj-a', 'sa', [
      { type: 'user', timestamp: '2026-04-27T10:00:02Z', sessionId: 'sa', message: { role: 'user', content: 'two' } },
    ])
    writeSession('-proj-b', 'sb', [
      { type: 'user', timestamp: '2026-04-27T10:00:00Z', sessionId: 'sb', message: { role: 'user', content: 'zero' } },
      { type: 'user', timestamp: '2026-04-27T10:00:01Z', sessionId: 'sb', message: { role: 'user', content: 'one' } },
    ])
    const events = await synthesizeClaudeTimeline()
    expect(events.map(e => e.prompt)).toEqual(['zero', 'one', 'two'])
    expect(events.map(e => e.projectId)).toEqual(['-proj-b', '-proj-b', '-proj-a'])
  })

  it('honors the since/until window', async () => {
    writeSession('-proj-a', 'sa', [
      { type: 'user', timestamp: '2026-04-26T10:00:00Z', sessionId: 'sa', message: { role: 'user', content: 'old' } },
      { type: 'user', timestamp: '2026-04-27T10:00:00Z', sessionId: 'sa', message: { role: 'user', content: 'new' } },
    ])
    const events = await synthesizeClaudeTimeline({ since: new Date('2026-04-27T00:00:00Z') })
    expect(events.map(e => e.prompt)).toEqual(['new'])
  })

  it('walks nested subagents/<...>/subagents/ directories recursively', async () => {
    // Top-level main session (so the project dir is non-empty)
    writeSession('-proj-a', 'sess-1', [
      { type: 'user', timestamp: '2026-04-27T10:00:00Z', sessionId: 'sess-1', message: { role: 'user', content: 'main' } },
    ])
    // First-level subagent at <sessionId>/subagents/agent-A.jsonl
    const subA = join(root, 'projects', '-proj-a', 'sess-1', 'subagents')
    mkdirSync(subA, { recursive: true })
    writeFileSync(
      join(subA, 'agent-A.jsonl'),
      JSON.stringify({ type: 'user', timestamp: '2026-04-27T10:00:01Z', sessionId: 'sess-1', isSidechain: true, agentId: 'A', message: { role: 'user', content: 'sub-a' } }) + '\n',
    )
    // Nested second-level subagent at <sessionId>/subagents/agent-A/subagents/agent-B.jsonl
    const subB = join(subA, 'agent-A', 'subagents')
    mkdirSync(subB, { recursive: true })
    writeFileSync(
      join(subB, 'agent-B.jsonl'),
      JSON.stringify({ type: 'user', timestamp: '2026-04-27T10:00:02Z', sessionId: 'sess-1', isSidechain: true, agentId: 'B', message: { role: 'user', content: 'sub-b' } }) + '\n',
    )
    const events = await synthesizeClaudeTimeline()
    expect(events.map(e => e.prompt)).toEqual(['main', 'sub-a', 'sub-b'])
    expect(events.map(e => e.agentId)).toEqual([undefined, 'A', 'B'])
  })

  it('refuses symlinked session files (phase-2 hardening)', async () => {
    const file = writeSession('-proj-a', 'real', [
      { type: 'user', timestamp: '2026-04-27T10:00:00Z', sessionId: 'real', message: { role: 'user', content: 'real' } },
    ])
    const linkPath = join(root, 'projects', '-proj-a', 'link.jsonl')
    symlinkSync(file, linkPath)
    const events = await synthesizeClaudeTimeline()
    // Only the real file is read; the symlink is rejected.
    expect(events.filter(e => e.prompt === 'real')).toHaveLength(1)
  })
})

describe('synthesizeSessionFile: what a debugging session needs from the transcript', () => {
  const at = (s: number): string => `2026-12-15T10:00:${String(s).padStart(2, '0')}.000Z`

  it('labels a tool_result with its tool and marks a failed one as an error', async () => {
    const file = writeSession('-work-app', 's1', [
      { type: 'assistant', timestamp: at(1), sessionId: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', timestamp: at(2), sessionId: 's1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'FAIL auth.spec.ts', is_error: true }] } },
      { type: 'user', timestamp: at(3), sessionId: 's1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-unknown', content: 'ok' }] } },
    ])
    const events = await synthesizeSessionFile(file, '-work-app')
    const posts = events.filter((e) => e.hookType === 'PostToolUse')
    expect(posts[0]).toMatchObject({ toolUseId: 'tu-1', toolName: 'Bash', isError: true })
    expect(posts[1]!.toolName).toBeUndefined()
    expect(posts[1]!.isError).toBeUndefined()
  })

  it('turns a compaction into a SessionStart with source "compact", like the live hook', async () => {
    const file = writeSession('-work-app', 's1', [
      { type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: at(5), sessionId: 's1', uuid: 'u-c', compactMetadata: { trigger: 'auto', preTokens: 167000 } },
    ])
    const events = await synthesizeSessionFile(file, '-work-app')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ hookType: 'SessionStart', sessionSource: 'compact', sessionId: 's1', ts: at(5), uuid: 'u-c' })
  })

  it('reads a prompt sent as a list of blocks (image, pasted file), but not injected meta messages', async () => {
    const file = writeSession('-work-app', 's1', [
      { type: 'user', timestamp: at(1), sessionId: 's1', message: { role: 'user', content: [{ type: 'image', source: {} }, { type: 'text', text: 'why does this screenshot show a 401?' }] } },
      { type: 'user', timestamp: at(2), sessionId: 's1', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Caveat: injected' }] } },
    ])
    const prompts = (await synthesizeSessionFile(file, '-work-app')).filter((e) => e.hookType === 'UserPromptSubmit')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.prompt).toBe('why does this screenshot show a 401?')
  })
})
