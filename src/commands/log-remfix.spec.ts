import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// Input checks, idempotency, warnings and failure isolation of `sessiontrace log` (review round P4-remfix-2).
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
  process.env['HOME'] = mkTmp('tt-logr-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-logr-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-logr-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-logr-claude-')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-logr-envlog-'), 'events.jsonl')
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

const store = (): string => join(mkTmp('tt-logr-store-'), 'worklog', 'events.jsonl')
const lines = (f: string): Array<Record<string, unknown>> => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [])
const iso = (ms: number): string => new Date(ms).toISOString()

async function start(f: string, extra: Record<string, string | undefined> = {}, c = capture()): Promise<{ code: number; taskID: string; c: Capture }> {
  const code = await log.runLogStart({ title: 'Plan work log', projectPath: '/fx/proj-a', store: f, ...extra }, c.io)
  const taskID = code === 0 && c.out.length > 0 ? (JSON.parse(c.out.join('')) as { taskID: string }).taskID : ''
  return { code, taskID, c }
}
const report = (f: string, taskId: string, extra: Record<string, string | undefined> = {}, c = capture()) =>
  log.runLogReport({ taskId, summary: 'progress', store: f, projectPath: '/fx/proj-a', ...extra }, c.io).then((code) => ({ code, c }))

describe('store location is never chmodded (C1)', () => {
  it('log start --store <file in a pre-existing 0755 dir> leaves that dir at 0755 and writes the file 0600', async () => {
    const dir = mkTmp('tt-logr-cwd-')
    chmodSync(dir, 0o755)
    const f = join(dir, 'events.jsonl')
    const r = await start(f)
    expect(r.code).toBe(0)
    expect(statSync(dir).mode & 0o777).toBe(0o755)
    expect(statSync(f).mode & 0o777).toBe(0o600)
  })
})

describe('a reused --event-id is a retry only for the same event (M2)', () => {
  const ID = '11111111-1111-4111-8111-111111111111'

  it('start retried with the same id and same session/tool/project writes once and prints the original task id', async () => {
    const f = store()
    const a = await start(f, { eventId: ID, sessionId: 'sess-1' })
    const b = await start(f, { eventId: ID, sessionId: 'sess-1' })
    expect(b.code).toBe(0)
    expect(b.taskID).toBe(a.taskID)
    expect(lines(f)).toHaveLength(1)
  })

  it('start reusing the id of an event from another session/project exits 2 and writes nothing', async () => {
    const f = store()
    await start(f, { eventId: ID, sessionId: 'sess-1' })
    const b = await start(f, { eventId: ID, sessionId: 'sess-2' })
    expect(b.code).toBe(2)
    expect(b.c.err.join('')).toContain('event id already used by a different event')
    expect(b.c.out).toEqual([])
    const c = await start(f, { eventId: ID, sessionId: 'sess-1', projectPath: '/fx/proj-b' })
    expect(c.code).toBe(2)
    expect(lines(f)).toHaveLength(1)
  })

  it('the same id and the same report is exit 0 with no second line', async () => {
    const f = store()
    const { taskID } = await start(f)
    expect((await report(f, taskID, { eventId: ID })).code).toBe(0)
    expect((await report(f, taskID, { eventId: ID })).code).toBe(0)
    expect(lines(f)).toHaveLength(2)
  })

  it('the same id on a report for a different task exits 2 with a clear message', async () => {
    const f = store()
    const t1 = (await start(f)).taskID
    const t2 = (await start(f)).taskID
    expect((await report(f, t1, { eventId: ID })).code).toBe(0)
    const r = await report(f, t2, { eventId: ID })
    expect(r.code).toBe(2)
    expect(r.c.err.join('')).toContain('event id already used by a different event')
    expect(lines(f)).toHaveLength(3)
  })

  it('a constant session id used as --event-id gives exit 2 on the second kind of event', async () => {
    const f = store()
    const { taskID } = await start(f, { eventId: '22222222-2222-4222-8222-222222222222', sessionId: '22222222-2222-4222-8222-222222222222' })
    const r = await report(f, taskID, { eventId: '22222222-2222-4222-8222-222222222222' })
    expect(r.code).toBe(2)
    expect(r.c.err.join('')).toContain('event id already used by a different event')
    const a = await log.runLogArchive({ taskId: taskID, store: f, eventId: '22222222-2222-4222-8222-222222222222', projectPath: '/fx/proj-a' }, capture().io)
    expect(a).toBe(2)
    expect(lines(f)).toHaveLength(1)
  })
})

describe('redaction note (M4)', () => {
  it('prints one stderr note with the count after the write; stdout stays the ids only', async () => {
    const f = store()
    const r = await start(f, { title: 'Rotate keys', summary: 'set DB_PASSWORD=hunter2hunter2 and GITHUB_TOKEN=abc' })
    expect(r.code).toBe(0)
    expect(lines(f)[0]!['summary']).toBe('set [redacted] and [redacted]')
    expect(r.c.err.join('')).toBe('sessiontrace log: note: 2 value(s) redacted from the report text\n')
    expect(Object.keys(JSON.parse(r.c.out.join('')) as object).sort()).toEqual(['eventID', 'store', 'taskID'])
  })

  it('prose that only mentions a token is neither redacted nor noted', async () => {
    const f = store()
    const r = await start(f, { title: 'Fixed token: expiry bug' })
    expect(r.code).toBe(0)
    expect(lines(f)[0]!['taskTitle']).toBe('Fixed token: expiry bug')
    expect(r.c.err).toEqual([])
  })

  it('no note is printed when the write fails', async () => {
    const f = store()
    const c = capture()
    const code = await log.runLogReport({ taskId: 'task_missing', summary: 'password=hunter2hunter2', store: f }, c.io)
    expect(code).toBe(2)
    expect(c.err.join('')).not.toContain('redacted')
  })
})

describe('unreadable-start detection only counts lines that name the task (L1)', () => {
  it.each([
    ['a project called main', 'main', { projectPath: '/fx/main' }],
    ['a source tool called claude', 'claude', { source: 'claude' }],
  ])('a short task id that matches %s is an unknown task (exit 2), not an unreadable start', async (_n, shortId, extra) => {
    const f = store()
    await start(f, extra as Record<string, string>)
    const r = await report(f, shortId)
    expect(r.code).toBe(2)
    expect(r.c.err.join('')).toContain(`unknown task ${shortId}`)
    expect(lines(f)).toHaveLength(1)
  })

  it('a damaged line that names the task is still an unreadable start (entry written, note printed)', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    appendFileSync(f, '{"schemaVersion":1,"kind":"task.started","taskID":"task_x1" truncated here\n')
    const r = await report(f, 'task_x1')
    expect(r.code).toBe(0)
    expect(r.c.err.join('')).toContain('unreadable')
  })

  it('a future-version line whose text contains the id is a newer-version start', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    appendFileSync(f, `${JSON.stringify({ schemaVersion: 2, kind: 'task.started', taskID: 'task_x2' })}\n`)
    const r = await report(f, 'task_x2')
    expect(r.code).toBe(0)
    expect(r.c.err.join('')).toContain('newer version')
  })

  it('a current-version line for ANOTHER task that merely contains the id is ignored', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    appendFileSync(f, `${JSON.stringify({ schemaVersion: 1, kind: 'task.started', taskID: 'task_other', taskTitle: 'about task_x3' })}\n`)
    const r = await report(f, 'task_x3')
    expect(r.code).toBe(2)
  })
})

describe('taskCheck on a huge task (L9a)', () => {
  it('computes the last event time of 300000 events without a RangeError', async () => {
    const { taskCheck } = await import('./log-task.js')
    const mk = (i: number, kind: 'task.started' | 'task.reported') => ({
      schemaVersion: 1 as const, id: `id${i}`, taskID: 'big', timestamp: new Date(NOW.getTime() - 1000 + i).toISOString(), kind,
      project: { name: 'p', path: '/fx/p' }, source: { tool: 'claude' },
    })
    const events = [mk(0, 'task.started'), ...Array.from({ length: 300_000 }, (_, i) => mk(i + 1, 'task.reported'))]
    const check = taskCheck({ kind: 'report', taskId: 'big', eventId: 'new', timestamp: NOW.toISOString(), explicitTimestamp: false, now: NOW.getTime() }, [])
    expect(check(events, '')).toEqual({ ok: true })
  })
})

describe('filesystem errors are named accurately (L2)', () => {
  // A directory used to be the fault here (EISDIR); it is now a refusal of its own ("not a regular file", log-safety.spec.ts).
  // The write fault is a read-only parent directory (EACCES from taking the lock); the read fault is a synthesized errno.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a write failure names the operation and the file (basename only, never the directory)', async () => {
    const dir = mkTmp('tt-logr-ro-')
    chmodSync(dir, 0o500)
    try {
      const c = capture()
      expect(await log.runLogStart({ title: 't', projectPath: '/fx/proj-a', store: join(dir, 'events.jsonl') }, c.io)).toBe(1)
      const msg = c.err.join('')
      expect(msg).toBe('sessiontrace log: could not write the report log: mkdir events.jsonl.lock (EACCES)\n')
      expect(msg).not.toContain(tmpdir())
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('a read failure during the state check says it could not read the report log', () => {
    const c = capture()
    const err = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read', path: '/some/dir/events.jsonl' })
    expect(log.reportFailure(err, c.io)).toBe(1)
    expect(c.err.join('')).toBe('sessiontrace log: could not read the report log: read events.jsonl (EIO)\n')
  })

  it.each(['EINVAL', 'EBADF'])('%s is an internal error (exit 1) that carries the code', (code) => {
    const c = capture()
    const err = Object.assign(new Error('boom'), { code, syscall: 'write', path: '/some/dir/events.jsonl' })
    expect(log.reportFailure(err, c.io)).toBe(1)
    expect(c.err.join('')).toBe(`sessiontrace log: internal error (${code}); this is a bug in sessiontrace, please report it\n`)
  })

  it('an errno error without syscall details keeps the plain write message', () => {
    const c = capture()
    expect(log.reportFailure(Object.assign(new Error('x'), { code: 'ENOSPC' }), c.io)).toBe(1)
    expect(c.err.join('')).toBe('sessiontrace log: could not write the report log (ENOSPC)\n')
  })
})

describe('the exclusion advisory never fails a write (L3)', () => {
  it('a filesystem fault while building the exclusion rules skips the note and still writes', async () => {
    const f = store()
    const c = capture({}, { exclude: () => { throw Object.assign(new Error('loop'), { code: 'ELOOP' }) } })
    const r = await start(f, {}, c)
    expect(r.code).toBe(0)
    expect(lines(f)).toHaveLength(1)
    expect(c.err).toEqual([])
  })

  it('an error that is not a filesystem fault is still surfaced (exit 1)', async () => {
    const c = capture({}, { exclude: () => { throw new TypeError('bug') } })
    expect((await start(store(), {}, c)).code).toBe(1)
  })
})
