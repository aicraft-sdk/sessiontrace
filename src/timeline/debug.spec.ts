import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildSessionDebug, findSessionFiles } from './debug.js'
import type { TimelineEvent } from './types.js'
import type { AddressInfo } from 'net'
import { createServer } from './server.js'
import type { SessionScanner } from './session-scan.js'

const SID = 'aaaaaaaa-1111-2222-3333-444444444444'
const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })

function makeRoot(): string {
  const r = mkdtempSync(join(tmpdir(), 'st-debug-'))
  roots.push(r)
  return r
}

const t = (s: number): string => new Date(Date.UTC(2026, 11, 15, 10, 0, s)).toISOString()

function assistant(s: number, id: string, usage: Record<string, number>, extra: Record<string, unknown> = {}, content: unknown[] = []): string {
  return JSON.stringify({
    type: 'assistant', timestamp: t(s), sessionId: SID, uuid: `u-${id}-${s}`,
    message: { id, model: 'claude-opus-5-5', role: 'assistant', content, usage, stop_reason: extra['stop_reason'] ?? null },
    ...extra,
  })
}

function writeSession(root: string): void {
  const proj = join(root, '-Users-dev-proj')
  mkdirSync(join(proj, SID, 'subagents'), { recursive: true })
  const main = [
    JSON.stringify({ type: 'user', timestamp: t(0), sessionId: SID, message: { role: 'user', content: 'fix the login test' } }),
    // One call written as two entries (thinking, then tool_use): counted once, with the last usage and stop reason.
    assistant(1, 'msg_1', { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000, output_tokens: 5 }),
    assistant(2, 'msg_1', { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000, output_tokens: 120 }, { stop_reason: 'tool_use' },
      [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { subagent_type: 'Explore', description: 'find it' } }]),
    JSON.stringify({ type: 'system', subtype: 'api_error', level: 'error', timestamp: t(3), sessionId: SID,
      error: { status: 529, error: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }, retryInMs: 1234.5, retryAttempt: 1, maxRetries: 10 }),
    JSON.stringify({ type: 'user', timestamp: t(20), sessionId: SID, toolUseResult: { agentId: 'sub1', status: 'completed' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'found it' }] } }),
    assistant(21, 'msg_2', { input_tokens: 5, cache_read_input_tokens: 20010, cache_creation_input_tokens: 900, output_tokens: 300 }, { stop_reason: 'tool_use' },
      [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'npm test' } }]),
    JSON.stringify({ type: 'user', timestamp: t(25), sessionId: SID,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', is_error: true, content: 'Exit code 1\n  FAIL login.spec.ts' }] } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: t(30), sessionId: SID, content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 180000 } }),
    assistant(31, 'msg_3', { input_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 8000, output_tokens: 32000 }, { stop_reason: 'max_tokens' }),
    JSON.stringify({ type: 'assistant', timestamp: t(40), sessionId: SID, isApiErrorMessage: true, error: 'rate_limit',
      message: { id: 'synthetic', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'API Error: Rate limit reached' }], usage: { input_tokens: 0, output_tokens: 0 } } }),
    '{not json',
  ]
  writeFileSync(join(proj, `${SID}.jsonl`), main.join('\n') + '\n')
  const sub = [
    assistant(5, 'msg_s1', { input_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 6000, output_tokens: 50 }, { agentId: 'sub1', isSidechain: true, stop_reason: 'tool_use' },
      [{ type: 'tool_use', id: 'toolu_grep', name: 'Grep', input: { pattern: 'login' } }]),
    assistant(15, 'msg_s2', { input_tokens: 4, cache_read_input_tokens: 6000, cache_creation_input_tokens: 400, output_tokens: 80 }, { agentId: 'sub1', isSidechain: true, stop_reason: 'end_turn' }),
  ]
  writeFileSync(join(proj, SID, 'subagents', 'agent-sub1.jsonl'), sub.join('\n') + '\n')
}

const hook = (s: number, hookType: TimelineEvent['hookType'], extra: Partial<TimelineEvent> = {}): TimelineEvent =>
  ({ ts: t(s), sessionId: SID, projectId: '-Users-dev-proj', cwd: '/Users/dev/proj', hookType, ...extra })

describe('buildSessionDebug (Claude transcript)', () => {
  it('reads calls, context, stop reasons, retries, API errors, tool errors, compactions and subagent lanes', async () => {
    const root = makeRoot()
    writeSession(root)
    const events = [
      hook(0, 'SessionStart'),
      hook(4, 'SubagentStart', { agentId: 'sub1', agentType: 'Explore', isSidechain: true }),
      hook(16, 'SubagentStop', { agentId: 'sub1', agentType: 'Explore', isSidechain: true }),
      hook(26, 'Notification', { reason: 'permission_prompt', detail: 'Claude needs your permission to use Bash' }),
      hook(41, 'StopFailure', { reason: 'rate_limit', detail: '429 Too Many Requests', isError: true }),
      hook(50, 'SessionEnd', { reason: 'prompt_input_exit' }),
    ]
    const d = await buildSessionDebug(SID, events, { projectsRoot: root })
    expect(d.provider).toBe('claude')
    expect(d.hasTranscript).toBe(true)
    expect(d.calls.map((c) => [c.lane, c.context, c.output, c.stopReason])).toEqual([
      ['main', 20010, 120, 'tool_use'],
      ['sub1', 6004, 50, 'tool_use'],
      ['sub1', 6404, 80, 'end_turn'],
      ['main', 20915, 300, 'tool_use'],
      ['main', 8003, 32000, 'max_tokens'],
    ])
    expect(d.calls[0]!.tools).toEqual(['Agent'])
    expect(d.stopReasons).toEqual({ tool_use: 3, end_turn: 1, max_tokens: 1, 'api error: rate_limit': 1 })
    expect(d.compactions).toEqual([{ ts: t(30), lane: 'main', trigger: 'auto', preTokens: 180000, source: 'transcript' }])
    const kinds = d.issues.map((i) => `${i.kind}:${i.label}`)
    expect(kinds).toEqual([
      'retry:529', 'tool_error:Bash', 'notification:permission_prompt', 'max_tokens:max_tokens',
      'api_error:rate_limit', 'stop_failure:rate_limit', 'session_end:prompt_input_exit',
    ])
    const retry = d.issues[0]!
    expect(retry).toMatchObject({ message: 'Overloaded', attempt: 1, maxRetries: 10, retryInMs: 1235 })
    expect(d.issues[1]!.message).toBe('Exit code 1 FAIL login.spec.ts')
    expect(d.lanes.map((l) => [l.id, l.label, l.calls])).toEqual([['main', 'main agent', 3], ['sub1', 'Explore', 2]])
    expect(d.window).toBe(200_000)
    expect(d.summary).toMatchObject({
      calls: 5, peakContext: 20915, apiErrors: 1, retries: 1, stopFailures: 1, toolErrors: 1, compactions: 1,
      subagents: 1, notifications: 1, endReason: 'prompt_input_exit', outputTokens: 32550,
    })
  })

  it('labels a subagent from the Agent call when no hook named it, and assumes the 1M window past 200K', async () => {
    const root = makeRoot()
    writeSession(root)
    const d = await buildSessionDebug(SID, [], { projectsRoot: root })
    expect(d.lanes.find((l) => l.id === 'sub1')!.label).toBe('Explore')
    const big = makeRoot()
    const proj = join(big, 'p')
    mkdirSync(proj)
    writeFileSync(join(proj, `${SID}.jsonl`), assistant(1, 'm', { input_tokens: 1, cache_read_input_tokens: 400000, output_tokens: 1 }) + '\n')
    expect((await buildSessionDebug(SID, [], { projectsRoot: big })).window).toBe(1_000_000)
  })

  it('without a transcript, reports an empty session instead of failing', async () => {
    const d = await buildSessionDebug(SID, [], { projectsRoot: join(makeRoot(), 'missing') })
    expect(d).toMatchObject({ hasTranscript: false, calls: [], issues: [], summary: { calls: 0, subagents: 0 } })
    expect(d.lanes.map((l) => l.id)).toEqual(['main'])
  })

  it('refuses symlinked subagent transcripts', async () => {
    const root = makeRoot()
    writeSession(root)
    const outside = join(makeRoot(), 'x.jsonl')
    writeFileSync(outside, assistant(7, 'evil', { input_tokens: 1, output_tokens: 1 }) + '\n')
    symlinkSync(outside, join(root, '-Users-dev-proj', SID, 'subagents', 'agent-evil.jsonl'))
    const files = await findSessionFiles(SID, root)
    expect(files.subagents.map((f) => f.split('/').pop())).toEqual(['agent-sub1.jsonl'])
  })
})

describe('buildSessionDebug (Cursor, hooks only)', () => {
  it('builds issues, compactions, stop reasons and subagent lanes from the hook events', async () => {
    const sid = 'cursor-conv-1'
    const ev = (s: number, hookType: TimelineEvent['hookType'], extra: Partial<TimelineEvent> = {}): TimelineEvent =>
      ({ ts: t(s), sessionId: sid, projectId: '-p', cwd: '/p', hookType, ...extra })
    const d = await buildSessionDebug(sid, [
      ev(0, 'SessionStart'),
      ev(2, 'PostToolUse', { toolName: 'Bash', isError: true, toolOutput: 'Command timed out after 30s', reason: 'timeout' }),
      ev(3, 'PostToolUse', { toolName: 'Read' }),
      ev(5, 'PreCompact', { reason: 'auto', context: { tokens: 120000, windowSize: 128000 } }),
      ev(8, 'SubagentStop', { agentType: 'explore', reason: 'error', detail: 'could not read', isError: true }),
      ev(9, 'Stop', { reason: 'completed' }),
      ev(10, 'StopFailure', { reason: 'error', isError: true }),
      ev(11, 'SessionEnd', { reason: 'user_close' }),
    ], { projectsRoot: makeRoot() })
    expect(d.provider).toBe('cursor')
    expect(d.window).toBe(128000)
    expect(d.summary.peakContext).toBe(120000)
    expect(d.compactions).toEqual([{ ts: t(5), lane: 'main', trigger: 'auto', preTokens: 120000, source: 'hook' }])
    expect(d.issues.map((i) => `${i.kind}:${i.label}`)).toEqual(['tool_error:Bash', 'tool_error:explore', 'stop_failure:error', 'session_end:user_close'])
    expect(d.stopReasons).toEqual({ completed: 1, error: 1 })
    expect(d.lanes.map((l) => [l.label, l.status])).toEqual([['main agent', null], ['explore', 'error']])
  })
})

describe('GET /api/debug.json', () => {
  it('rejects a bad session id and answers with the transcript and the hook events merged', async () => {
    const root = makeRoot()
    writeSession(join(root, 'projects'))
    const saved = process.env['CLAUDE_CONFIG_DIR']
    process.env['CLAUDE_CONFIG_DIR'] = root
    const seen: unknown[] = []
    const scanner: Pick<SessionScanner, 'summaries' | 'timeline'> = {
      summaries: async () => [],
      timeline: async (q) => { seen.push(q); return [hook(41, 'StopFailure', { reason: 'rate_limit', isError: true })] },
    }
    const server = createServer({ scanner })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      for (const bad of ['', '../x', 'a b', 'x'.repeat(129)]) {
        expect((await fetch(`${base}/api/debug.json?session=${encodeURIComponent(bad)}`)).status, bad).toBe(400)
      }
      const r = await fetch(`${base}/api/debug.json?session=${SID}`)
      expect(r.status).toBe(200)
      const body = await r.json()
      expect(seen).toEqual([{ session: SID }])
      expect(body.summary).toMatchObject({ calls: 5, stopFailures: 1, compactions: 1 })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
      if (saved === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = saved
    }
  })
})
