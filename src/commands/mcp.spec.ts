import { describe, it, expect, afterAll } from 'vitest'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultProjectFrom } from './mcp.js'

describe('defaultProjectFrom', () => {
  it('prefers SESSIONTRACE_PROJECT_DIR, then CLAUDE_PROJECT_DIR, then the working directory', () => {
    expect(defaultProjectFrom({ SESSIONTRACE_PROJECT_DIR: '/a', CLAUDE_PROJECT_DIR: '/b' }, '/c', '/home/u')).toBe('/a')
    expect(defaultProjectFrom({ CLAUDE_PROJECT_DIR: '/b/' }, '/c', '/home/u')).toBe('/b')
    expect(defaultProjectFrom({}, '/c/d', '/home/u')).toBe('/c/d')
  })

  it('has no default when started in the home or root directory, or with an unexpanded ${workspaceFolder}', () => {
    expect(defaultProjectFrom({}, '/home/u', '/home/u')).toBeNull()
    expect(defaultProjectFrom({}, '/', null)).toBeNull()
    expect(defaultProjectFrom({ SESSIONTRACE_PROJECT_DIR: '${workspaceFolder}' }, '/home/u', '/home/u')).toBeNull()
  })
})

// Integration: the BUILT CLI (`pnpm run build` first), like cli-emptyhome.spec.ts, in a sandbox HOME with one Claude
// transcript and one hook capture, driven over stdio the way Claude Code and Cursor drive it.
const CLI_PATH = fileURLToPath(new URL('../../dist/cli.js', import.meta.url))
const SECRET = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const made: string[] = []
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

function sandbox() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tt-mcp-')))
  made.push(home)
  const proj = join(home, 'code', 'demo')
  mkdirSync(proj, { recursive: true })
  const dir = join(home, '.claude', 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const sid = '11111111-2222-3333-4444-555555555555'
  const t = (s: number) => new Date(Date.now() - (600 - s) * 1000).toISOString()
  const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 }
  const lines = [
    { type: 'user', sessionId: sid, cwd: proj, uuid: 'u1', timestamp: t(0), message: { role: 'user', content: `run the tests, key ${SECRET}` } },
    { type: 'assistant', sessionId: sid, cwd: proj, uuid: 'a1', parentUuid: 'u1', timestamp: t(5), message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'pnpm test' } }], usage } },
    { type: 'user', sessionId: sid, cwd: proj, uuid: 'u2', parentUuid: 'a1', timestamp: t(30), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: `Error: 3 tests failed ${SECRET}` }] } },
    { type: 'assistant', sessionId: sid, cwd: proj, uuid: 'a2', parentUuid: 'u2', timestamp: t(35), message: { id: 'm2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Tests failed.' }], usage } },
  ]
  writeFileSync(join(dir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  const env = { PATH: process.env['PATH'] ?? '', HOME: home }
  const hook = spawnSync(process.execPath, [CLI_PATH, 'hook-handler', '--event', 'StopFailure'], {
    input: JSON.stringify({ session_id: sid, cwd: proj, hook_event_name: 'StopFailure', error: 'rate_limit', error_details: 'Rate limited; retry after 30s' }),
    env, encoding: 'utf8', timeout: 30_000,
  })
  expect(hook.status).toBe(0)
  return { home, proj, sid, env }
}

function client(child: ChildProcessWithoutNullStreams) {
  let buf = ''
  const nonJson: string[] = []
  const waiting = new Map<number, (m: Record<string, unknown>) => void>()
  child.stdout.on('data', (d: Buffer) => {
    buf += d.toString()
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      try {
        const m = JSON.parse(line) as Record<string, unknown>
        waiting.get(m['id'] as number)?.(m)
      } catch {
        nonJson.push(line)
      }
    }
  })
  let n = 0
  const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, any>>((resolve) => {
    const id = ++n
    waiting.set(id, resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  const call = async (name: string, args: Record<string, unknown> = {}) => (await rpc('tools/call', { name, arguments: args }))['result']
  return { rpc, call, nonJson }
}

describe('built CLI: sessiontrace mcp over stdio', () => {
  it('the CLI is built', () => {
    expect(existsSync(CLI_PATH)).toBe(true)
  })

  it('answers a legacy client end to end, keeps stdout pure, redacts secrets and exits 0 when stdin closes', async () => {
    const { proj, sid, env } = sandbox()
    const child = spawn(process.execPath, [CLI_PATH, 'mcp'], { cwd: proj, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const { rpc, call, nonJson } = client(child)
    const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)))

    const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'spec', version: '1' } })
    expect(init['result']).toMatchObject({ protocolVersion: '2025-11-25', serverInfo: { name: 'sessiontrace' } })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    const tools = (await rpc('tools/list'))['result'].tools.map((t: { name: string }) => t.name)
    expect(tools).toEqual(['compare_sessions', 'cost_summary', 'get_session', 'list_sessions', 'search_events', 'search_sessions', 'session_timeline'])

    const list = (await call('list_sessions')).structuredContent
    expect(list.scope).toBe(proj)
    expect(list.sessions).toHaveLength(1)
    expect(list.sessions[0]).toMatchObject({ sessionId: sid, status: 'failed', providers: ['claude'] })
    expect(list.sessions[0].costUSD).toBeGreaterThan(0)

    const session = (await call('get_session')).structuredContent
    expect(session).toMatchObject({ sessionId: sid, status: 'failed', lastTurnEnd: { event: 'StopFailure', reason: 'rate_limit' } })
    expect(session.counts).toMatchObject({ toolCalls: 1, toolErrors: 1, apiErrors: 1 })

    const timeline = await call('session_timeline', { include_text: true })
    expect(timeline.isError).toBe(false)
    expect(timeline.content[0].text).toContain('[redacted]')
    expect(JSON.stringify([list, session, timeline])).not.toContain(SECRET)

    const cost = (await call('cost_summary', { period: 'today' })).structuredContent
    expect(cost.sessions).toBe(1)

    const modern = await rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } })
    expect(modern['result'].resultType).toBe('complete')

    const started = Date.now()
    child.stdin.end()
    expect(await exited).toBe(0)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(nonJson).toEqual([])
  }, 60_000)
})
