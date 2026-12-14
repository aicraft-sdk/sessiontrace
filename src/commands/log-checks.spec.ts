import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// Input checks, idempotency, warnings and failure isolation of `tokentracker log` (review round P4-remfix-1).
// Same isolation as log.spec.ts: every data-path env var is redirected BEFORE log.js is imported.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let log: typeof import('./log.js')

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-logc-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-logc-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-logc-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-logc-claude-')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-logc-envlog-'), 'events.jsonl')
  isolateDataPathEnv(mkTmp)
  log = await import('./log.js')
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

const exitCodeBefore = process.exitCode
afterEach(() => { process.exitCode = exitCodeBefore })

const NOW = new Date('2026-10-01T09:00:00.000Z')
const HOUR = 3_600_000
const EXCLUDE = { home: '/fx-home', tmpDirs: ['/fx-tmp'], recapCwd: '/fx-cache/worklog-recap-cwd', extra: [] as string[] }
const chr = (...cps: number[]): string => String.fromCodePoint(...cps)

interface Capture { io: import('./log.js').LogIo; out: string[]; err: string[] }
function capture(env: NodeJS.ProcessEnv = {}, over: Partial<import('./log.js').LogIo> = {}): Capture {
  const out: string[] = []
  const err: string[] = []
  return {
    out, err,
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), env, cwd: () => '/', now: () => NOW, pathExists: () => true, exclude: () => EXCLUDE, ...over },
  }
}

const store = (): string => join(mkTmp('tt-logc-store-'), 'worklog', 'events.jsonl')
const lines = (f: string): Array<Record<string, unknown>> => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [])
const iso = (ms: number): string => new Date(ms).toISOString()

async function start(f: string, extra: Record<string, string | undefined> = {}, c = capture()): Promise<{ code: number; taskID: string; c: Capture }> {
  const code = await log.runLogStart({ title: 'Plan work log', projectPath: '/fx/proj-a', store: f, ...extra }, c.io)
  const taskID = code === 0 && c.out.length > 0 ? (JSON.parse(c.out.join('')) as { taskID: string }).taskID : ''
  return { code, taskID, c }
}
const report = (f: string, taskId: string, extra: Record<string, string | undefined> = {}, c = capture()) =>
  log.runLogReport({ taskId, summary: 'progress', store: f, projectPath: '/fx/proj-a', ...extra }, c.io).then((code) => ({ code, c }))

describe('--timestamp validation', () => {
  it('a real-looking but impossible UTC date is rejected, not rolled over (exit 2)', async () => {
    const f = store()
    const r = await start(f, { timestamp: '2026-02-30T00:00:00Z' })
    expect(r.code).toBe(2)
    expect(r.c.err.join('')).toContain('--timestamp')
    expect(existsSync(f)).toBe(false)
  })

  it('an offset-less time is rejected with a message that says UTC', async () => {
    const r = await start(store(), { timestamp: '2026-10-01T09:00:00' })
    expect(r.code).toBe(2)
    expect(r.c.err.join('')).toMatch(/UTC/)
  })

  it('an explicit offset is normalized to UTC; an impossible date with an offset is rejected too', async () => {
    const f = store()
    expect((await start(f, { timestamp: '2026-10-01T11:00:00+02:00' })).code).toBe(0)
    expect(lines(f)[0]!['timestamp']).toBe('2026-10-01T09:00:00.000Z')
    expect((await start(store(), { timestamp: '2026-02-30T00:00:00+02:00' })).code).toBe(2)
    expect((await start(store(), { timestamp: '2026-10-01T09:00:00.5Z' })).code).toBe(0)
  })
})

describe('--timestamp window (24 h rule)', () => {
  it('more than 24 h in the future is rejected, 23 h is fine', async () => {
    expect((await start(store(), { timestamp: iso(NOW.getTime() + 25 * HOUR) })).code).toBe(2)
    const ok = await start(store(), { timestamp: iso(NOW.getTime() + 23 * HOUR) })
    expect(ok.code).toBe(0)
    const bad = await start(store(), { timestamp: iso(NOW.getTime() + 25 * HOUR) })
    expect(bad.c.err.join('')).toMatch(/future/)
  })

  it('a report stamped before its task started is rejected; at the start instant it is fine', async () => {
    const f = store()
    const { taskID } = await start(f)
    const early = await report(f, taskID, { timestamp: iso(NOW.getTime() - HOUR) })
    expect(early.code).toBe(2)
    expect(early.c.err.join('')).toMatch(/before the task started/)
    expect((await report(f, taskID, { timestamp: iso(NOW.getTime()) })).code).toBe(0)
    expect(lines(f)).toHaveLength(2)
  })

  it('a report on a task with no event for 24 h or more is accepted with a stderr note about the 24 h rule', async () => {
    const f = store()
    const { taskID } = await start(f, { timestamp: iso(NOW.getTime() - 48 * HOUR) })
    const late = await report(f, taskID)
    expect(late.code).toBe(0)
    expect(late.c.err.join('')).toContain('task already shows Done (24h rule)')
    expect(lines(f)).toHaveLength(2)
    const fresh = await report(f, taskID) // the late report counted: the task is open again
    expect(fresh.c.err).toEqual([])
  })
})

describe('--event-id idempotency key', () => {
  const ID = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f'

  it('a retried start with the same id writes once and prints the same task id', async () => {
    const f = store()
    const a = await start(f, { eventId: ID })
    const b = await start(f, { eventId: ID })
    expect([a.code, b.code]).toEqual([0, 0])
    expect(b.taskID).toBe(a.taskID)
    expect(JSON.parse(b.c.out.join('')) as { eventID: string }).toMatchObject({ eventID: ID })
    expect(lines(f)).toHaveLength(1)
    expect(lines(f)[0]!['id']).toBe(ID)
  })

  it('a retried report and a retried archive write once', async () => {
    const f = store()
    const { taskID } = await start(f)
    const R = '11111111-2222-4333-8444-555555555555'
    const A = '99999999-8888-4777-8666-555555555555'
    expect((await report(f, taskID, { eventId: R })).code).toBe(0)
    expect((await report(f, taskID, { eventId: R })).code).toBe(0)
    expect(await log.runLogArchive({ taskId: taskID, store: f, projectPath: '/fx/proj-a', eventId: A }, capture().io)).toBe(0)
    expect(await log.runLogArchive({ taskId: taskID, store: f, projectPath: '/fx/proj-a', eventId: A }, capture().io)).toBe(0)
    expect(lines(f).map((e) => e['kind'])).toEqual(['task.started', 'task.reported', 'task.archived'])
  })

  it('a retried report still succeeds after its task was archived in between', async () => {
    const f = store()
    const { taskID } = await start(f)
    const R = '11111111-2222-4333-8444-555555555555'
    await report(f, taskID, { eventId: R })
    await log.runLogArchive({ taskId: taskID, store: f, projectPath: '/fx/proj-a' }, capture().io)
    expect((await report(f, taskID, { eventId: R })).code).toBe(0)
    expect(lines(f)).toHaveLength(3)
  })

  it('an id that is not a UUID is a usage error (exit 2)', async () => {
    const r = await start(store(), { eventId: 'not-a-uuid' })
    expect(r.code).toBe(2)
    expect(r.c.err.join('')).toContain('--event-id')
  })
})

describe('hidden characters and secrets through the CLI', () => {
  it('a title with tag characters and a bidi override is cleaned, and a secret in it is redacted', async () => {
    const f = store()
    await start(f, { title: `Fix${chr(0xe0041, 0x202e)} login sk-ant-api03-abcdefghijklmnopqrstuv` })
    expect(lines(f)[0]!['taskTitle']).toBe('Fix login [redacted]')
  })

  it('a project path with an invisible or bidi character is rejected (not stripped), exit 2', async () => {
    for (const h of [chr(0x202e), chr(0xe0041), chr(0x200b), chr(0x61c)]) {
      const f = store()
      const r = await start(f, { projectPath: `/fx/pro${h}j` })
      expect(r.code).toBe(2)
      expect(existsSync(f)).toBe(false)
    }
  })
})

describe('warnings that never change the exit code', () => {
  it('a project under an excluded location warns that it will not show, and is still recorded', async () => {
    const f = store()
    const r = await start(f, { projectPath: '/fx-tmp/scratch' })
    expect(r.code).toBe(0)
    expect(r.c.err.join('')).toMatch(/excluded from the work log/)
    expect(lines(f)).toHaveLength(1)
    expect(r.c.out).not.toEqual([])
  })

  it('agent config directories are excluded too', async () => {
    for (const p of ['/fx-home/.claude/projects/x', '/fx-home/.cursor/y', '/fx-home/.codex']) {
      const r = await start(store(), { projectPath: p })
      expect(r.code, p).toBe(0)
      expect(r.c.err.join(''), p).toMatch(/excluded from the work log/)
    }
  })

  it('a normal project path prints no warning', async () => {
    const r = await start(store())
    expect(r.c.err).toEqual([])
  })

  it('a project path that does not exist warns but is accepted', async () => {
    const f = store()
    const r = await start(f, {}, capture({}, { pathExists: () => false }))
    expect(r.code).toBe(0)
    expect(r.c.err.join('')).toMatch(/does not exist/)
    expect(lines(f)).toHaveLength(1)
  })

  it('an invalid CLAUDE_CODE_SESSION_ID is dropped with a warning, the entry is still written without a session', async () => {
    const f = store()
    const r = await start(f, {}, capture({ CLAUDE_CODE_SESSION_ID: 'bad id!' }))
    expect(r.code).toBe(0)
    expect(r.c.err.join('')).toMatch(/CLAUDE_CODE_SESSION_ID/)
    expect((lines(f)[0]!['source'] as Record<string, unknown>)['sessionID']).toBeUndefined()
  })

  it('a valid CLAUDE_CODE_SESSION_ID is used silently', async () => {
    const f = store()
    const r = await start(f, {}, capture({ CLAUDE_CODE_SESSION_ID: 'abc-123' }))
    expect(r.c.err).toEqual([])
    expect((lines(f)[0]!['source'] as Record<string, unknown>)['sessionID']).toBe('abc-123')
  })
})

describe('stdout trouble after a successful append', () => {
  it('a throwing stdout (EPIPE) keeps exit 0 and the entry stays written', async () => {
    const f = store()
    const c = capture({}, { stdout: () => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) } })
    const code = await log.runLogStart({ title: 'x', projectPath: '/fx/proj-a', store: f }, c.io)
    expect(code).toBe(0)
    expect(lines(f)).toHaveLength(1)
    expect(c.err).toEqual([])
  })

  it('the system stdout swallows asynchronous stream errors instead of crashing the process', () => {
    const io = log.systemIo()
    const others = process.stdout.listeners('error')
    process.stdout.removeAllListeners('error')
    try {
      io.stdout('')
      // With no listener an emitted 'error' would throw out of the emitter and kill the process (exit 1 after a durable append).
      expect(() => process.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow()
    } finally {
      process.stdout.removeAllListeners('error')
      for (const l of others) process.stdout.on('error', l as (err: Error) => void)
    }
  })
})

describe('a task whose start line this version cannot read', () => {
  const future = (id: string): string => `${JSON.stringify({ schemaVersion: 2, id: 'f1', taskID: id, kind: 'task.started', timestamp: '2026-10-01T08:00:00Z', project: { name: 'a', path: '/fx/proj-a' }, source: { tool: 'x' }, extra: true })}\n`

  it('a report is written with a note instead of failing as an unknown task', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    appendFileSync(f, future('task_future_1'))
    const r = await report(f, 'task_future_1')
    expect(r.code).toBe(0)
    expect(r.c.err.join('')).toContain('log has entries from a newer version; cannot verify task')
    expect(lines(f)).toHaveLength(2)
  })

  it('an unreadable (malformed) line that names the task also gets a note, not exit 2', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    appendFileSync(f, '{"schemaVersion":1,"taskID":"task_broken_1","kind":"task.started",\n')
    const r = await report(f, 'task_broken_1')
    expect(r.code).toBe(0)
    expect(r.c.err.join('')).toMatch(/unreadable.*cannot verify task/)
  })

  it('a task id that appears nowhere is still unknown (exit 2) even when the log has newer lines', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    appendFileSync(f, future('task_future_1'))
    const r = await report(f, 'task_nobody_9')
    expect(r.code).toBe(2)
    expect(r.c.err.join('')).toContain('unknown task task_nobody_9')
    expect(lines(f)).toHaveLength(1)
  })

  it('archive behaves the same way', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    appendFileSync(f, future('task_future_1'))
    const c = capture()
    expect(await log.runLogArchive({ taskId: 'task_future_1', store: f, projectPath: '/fx/proj-a' }, c.io)).toBe(0)
    expect(c.err.join('')).toContain('cannot verify task')
  })
})
