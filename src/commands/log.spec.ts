import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { resetProjectFoldersCache } from '../project-folders.js'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// log.ts statically pulls worklog/deps.ts and with it the provider modules, which capture
// homedir() when first imported: isolate every data-path env var BEFORE the dynamic import.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_LOG_SOURCE', 'TZ', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let log: typeof import('./log.js')
let envLogFile = ''

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-log-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-log-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-log-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-log-claude-')
  envLogFile = join(mkTmp('tt-log-envlog-'), 'events.jsonl')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = envLogFile
  delete process.env['TOKENTRACKER_LOG_SOURCE']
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
afterEach(() => {
  process.exitCode = exitCodeBefore
})

interface Capture { io: import('./log.js').LogIo; out: string[]; err: string[] }
function capture(env: NodeJS.ProcessEnv = {}, cwd = '/'): Capture {
  const out: string[] = []
  const err: string[] = []
  return {
    out, err,
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), env, cwd: () => cwd, now: () => new Date('2026-10-01T09:00:00.000Z'), pathExists: () => true, exclude: () => ({ home: '/fx-home', tmpDirs: ['/fx-tmp'], recapCwd: '/fx-cache/worklog-recap-cwd', extra: [] }) },
  }
}

function store(): string {
  return join(mkTmp('tt-log-store-'), 'worklog', 'events.jsonl')
}

const lines = (f: string): Array<Record<string, unknown>> => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [])

async function start(f: string, extra: Record<string, string | undefined> = {}, c = capture()): Promise<{ code: number; taskID: string; c: Capture }> {
  const code = await log.runLogStart({ title: 'Plan work log', projectPath: '/fx/proj-a', store: f, ...extra }, c.io)
  const taskID = code === 0 ? (JSON.parse(c.out.join('')) as { taskID: string }).taskID : ''
  return { code, taskID, c }
}

describe('log start', () => {
  it('start requires --title (exit 2)', async () => {
    const f = store()
    const c = capture()
    expect(await log.runLogStart({ store: f }, c.io)).toBe(2)
    expect(c.err.join('')).toContain('--title is required')
    expect(c.out).toEqual([])
    expect(existsSync(f)).toBe(false)
  })

  it('prints {taskID,eventID,store} and writes one task.started line with the Decision 4 keys', async () => {
    const f = store()
    const { code, c } = await start(f, { summary: 'kickoff', sessionId: 'sess-1' })
    expect(code).toBe(0)
    const printed = JSON.parse(c.out.join('')) as { taskID: string; eventID: string; store: string }
    expect(Object.keys(printed).sort()).toEqual(['eventID', 'store', 'taskID'])
    expect(printed.store).toBe(f)
    const [ev] = lines(f)
    expect(Object.keys(ev!).sort()).toEqual(['id', 'kind', 'project', 'schemaVersion', 'source', 'summary', 'taskID', 'taskTitle', 'timestamp'])
    expect(ev).toMatchObject({ kind: 'task.started', id: printed.eventID, taskID: printed.taskID, taskTitle: 'Plan work log', summary: 'kickoff', timestamp: '2026-10-01T09:00:00.000Z', source: { tool: 'unknown', sessionID: 'sess-1' } })
    expect(printed.taskID).toMatch(/^task_[0-9a-z]+_[0-9a-f]{8}$/)
    expect(c.err).toEqual([])
  })

  it('project resolved from --project-path (git root of a subdirectory, relative to cwd) when project folders may be read', async () => {
    const root = mkTmp('tt-log-proj-')
    mkdirSync(join(root, '.git'))
    mkdirSync(join(root, 'packages', 'sub'), { recursive: true })
    const f = store()
    process.env['TOKENTRACKER_READ_PROJECT_FOLDERS'] = '1'
    resetProjectFoldersCache()
    try {
      await start(f, { projectPath: join(root, 'packages', 'sub') })
      await start(f, { projectPath: 'packages/sub' }, capture({}, root))
    } finally {
      delete process.env['TOKENTRACKER_READ_PROJECT_FOLDERS']
      resetProjectFoldersCache()
    }
    for (const ev of lines(f)) expect(ev['project']).toEqual({ name: root.split('/').pop(), path: root })
    expect(lines(f)).toHaveLength(2)
  })

  it('by default the project is the given folder itself: nothing inside it is probed', async () => {
    const root = mkTmp('tt-log-proj-')
    mkdirSync(join(root, '.git'))
    mkdirSync(join(root, 'packages', 'sub'), { recursive: true })
    const f = store()
    await start(f, { projectPath: join(root, 'packages', 'sub') })
    expect(lines(f)[0]!['project']).toEqual({ name: 'sub', path: join(root, 'packages', 'sub') })
  })

  it('project defaults to the working directory', async () => {
    const root = mkTmp('tt-log-cwd-')
    const f = store()
    await start(f, { projectPath: undefined }, capture({}, root))
    expect((lines(f)[0]!['project'] as { path: string }).path).toBe(root)
  })

  it('source default from CLAUDECODE, Cursor env, TOKENTRACKER_LOG_SOURCE, else unknown; --source beats all and is normalized', async () => {
    const tool = async (env: NodeJS.ProcessEnv, source?: string): Promise<unknown> => {
      const f = store()
      await start(f, { source }, capture(env))
      return (lines(f)[0]!['source'] as { tool: string }).tool
    }
    expect(await tool({ CLAUDECODE: '1' })).toBe('claude')
    expect(await tool({ CURSOR_AGENT: '1' })).toBe('cursor')
    expect(await tool({ CURSOR_TRACE_ID: 'abc' })).toBe('cursor')
    expect(await tool({ CLAUDECODE: '1', TOKENTRACKER_LOG_SOURCE: 'Custom Tool' })).toBe('custom-tool')
    expect(await tool({})).toBe('unknown')
    expect(await tool({ CLAUDECODE: '1' }, 'Aider')).toBe('aider')
    expect(await tool({}, 'Claude Code!')).toBe('claude-code')
  })

  it('session id defaults from CLAUDE_CODE_SESSION_ID; an unusable env value is dropped; an invalid flag exits 2', async () => {
    const f = store()
    await start(f, {}, capture({ CLAUDE_CODE_SESSION_ID: 'abc-123' }))
    await start(f, {}, capture({ CLAUDE_CODE_SESSION_ID: 'has space\n' }))
    expect((lines(f)[0]!['source'] as { sessionID?: string }).sessionID).toBe('abc-123')
    expect((lines(f)[1]!['source'] as { sessionID?: string }).sessionID).toBeUndefined()
    const bad = await start(store(), { sessionId: 'has space' })
    expect(bad.code).toBe(2)
  })

  it('--store beats TOKENTRACKER_WORKLOG_FILE, which is the default otherwise', async () => {
    const f = store()
    await start(f)
    expect(lines(f)).toHaveLength(1)
    expect(existsSync(envLogFile)).toBe(false)
    const c = capture()
    expect(await log.runLogStart({ title: 'via env', projectPath: '/fx/proj-a' }, c.io)).toBe(0)
    expect(lines(envLogFile)).toHaveLength(1)
    expect((JSON.parse(c.out.join('')) as { store: string }).store).toBe(envLogFile)
  })

  it('--timestamp: offsets are normalized to UTC, invalid values exit 2', async () => {
    const f = store()
    expect((await start(f, { timestamp: '2026-10-01T11:00:00+02:00' })).code).toBe(0)
    expect(lines(f)[0]!['timestamp']).toBe('2026-10-01T09:00:00.000Z')
    for (const bad of ['yesterday', '1', '2026-13-45T00:00:00Z', '']) {
      const r = await start(store(), { timestamp: bad })
      expect(r.code, bad).toBe(2)
      expect(r.c.err.join('')).toContain('--timestamp')
    }
  })

  it('titles lose ANSI, control characters and newlines; over-long text and absurd project paths exit 2 without writing', async () => {
    const f = store()
    await start(f, { title: '\u001b[31mred\u001b[0m\nline\u0000two' })
    expect(lines(f)[0]!['taskTitle']).toBe('red linetwo') // the newline becomes a space, the NUL is dropped
    const g = store()
    for (const extra of [
      { title: 'x'.repeat(121) },
      { summary: 'y'.repeat(501) },
      { title: 'z'.repeat(50_000) },
      { projectPath: `/${'p'.repeat(1100)}` },
      { projectPath: '/ok/\u0000bad' },
      { projectPath: '/' },
    ]) {
      const r = await start(g, extra)
      expect(r.code, JSON.stringify(extra).slice(0, 40)).toBe(2)
      expect(r.c.out).toEqual([])
    }
    expect(existsSync(g)).toBe(false)
  })
})

describe('log report and archive', () => {
  it('start then report then archive writes 3 lines, quietly', async () => {
    const f = store()
    const { taskID } = await start(f)
    const r = capture()
    expect(await log.runLogReport({ taskId: taskID, summary: 'wired the store', title: 'Better title', store: f, projectPath: '/fx/proj-a' }, r.io)).toBe(0)
    const a = capture()
    expect(await log.runLogArchive({ taskId: taskID, summary: 'all done', store: f, projectPath: '/fx/proj-a' }, a.io)).toBe(0)
    expect([r.out, r.err, a.out, a.err]).toEqual([[], [], [], []])
    const written = lines(f)
    expect(written.map((e) => e['kind'])).toEqual(['task.started', 'task.reported', 'task.archived'])
    expect(written.map((e) => e['taskID'])).toEqual([taskID, taskID, taskID])
    expect(written[1]).toMatchObject({ summary: 'wired the store', taskTitle: 'Better title' })
    expect(written[2]).toMatchObject({ summary: 'all done' })
  })

  it('report needs --task-id and --summary (exit 2)', async () => {
    const f = store()
    expect(await log.runLogReport({ summary: 's', store: f }, capture().io)).toBe(2)
    const c = capture()
    expect(await log.runLogReport({ taskId: 'task_x_1', store: f }, c.io)).toBe(2)
    expect(c.err.join('')).toContain('--summary is required')
    expect(await log.runLogArchive({ store: f }, capture().io)).toBe(2)
    expect(existsSync(f)).toBe(false)
  })

  it('unknown task exits 2 and writes nothing', async () => {
    const f = store()
    await start(f)
    const c = capture()
    expect(await log.runLogReport({ taskId: 'task_nope_1', summary: 's', store: f, projectPath: '/fx/proj-a' }, c.io)).toBe(2)
    expect(c.err.join('')).toContain('unknown task task_nope_1')
    expect(await log.runLogArchive({ taskId: 'task_nope_1', store: f, projectPath: '/fx/proj-a' }, capture().io)).toBe(2)
    expect(lines(f)).toHaveLength(1)
  })

  it('report on archived exits 3', async () => {
    const f = store()
    const { taskID } = await start(f)
    await log.runLogArchive({ taskId: taskID, store: f, projectPath: '/fx/proj-a' }, capture().io)
    const c = capture()
    expect(await log.runLogReport({ taskId: taskID, summary: 'late', store: f, projectPath: '/fx/proj-a' }, c.io)).toBe(3)
    expect(c.err.join('')).toContain('archived')
    expect(lines(f).map((e) => e['kind'])).toEqual(['task.started', 'task.archived'])
  })

  it('archive twice writes once', async () => {
    const f = store()
    const { taskID } = await start(f)
    const opts = { taskId: taskID, store: f, projectPath: '/fx/proj-a' }
    expect(await log.runLogArchive(opts, capture().io)).toBe(0)
    expect(await log.runLogArchive(opts, capture().io)).toBe(0)
    expect(lines(f).filter((e) => e['kind'] === 'task.archived')).toHaveLength(1)
  })

  it('concurrent archive + archive writes one archive line', async () => {
    const f = store()
    const { taskID } = await start(f)
    const opts = { taskId: taskID, store: f, projectPath: '/fx/proj-a' }
    const codes = await Promise.all([log.runLogArchive(opts, capture().io), log.runLogArchive(opts, capture().io)])
    expect(codes).toEqual([0, 0])
    expect(lines(f).filter((e) => e['kind'] === 'task.archived')).toHaveLength(1)
  })

  it('concurrent report + archive never leaves a report after the archive', async () => {
    for (let round = 0; round < 10; round++) {
      const f = store()
      const { taskID } = await start(f)
      const base = { taskId: taskID, store: f, projectPath: '/fx/proj-a' }
      const [reportCode] = await Promise.all([log.runLogReport({ ...base, summary: 'racing' }, capture().io), log.runLogArchive(base, capture().io)])
      const kinds = lines(f).map((e) => e['kind'])
      if (reportCode === 0) expect(['task.started', 'task.reported', 'task.archived']).toEqual(kinds)
      else expect([reportCode, kinds]).toEqual([3, ['task.started', 'task.archived']])
    }
  })

  it('20 parallel reports all land as intact lines', async () => {
    const f = store()
    const { taskID } = await start(f)
    const codes = await Promise.all(Array.from({ length: 20 }, (_, i) => log.runLogReport({ taskId: taskID, summary: `s${i}`, store: f, projectPath: '/fx/proj-a' }, capture().io)))
    expect(codes).toEqual(Array(20).fill(0))
    expect(lines(f)).toHaveLength(21)
  })
})

describe('log failure handling (never a crash for the calling agent)', () => {
  it('a store held by a live process exits 75 naming the lock path', async () => {
    const f = store()
    mkdirSync(join(f, '..'), { recursive: true })
    mkdirSync(`${f}.lock`)
    writeFileSync(join(`${f}.lock`, 'info.json'), JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() }))
    const c = capture()
    c.io.lock = { timeoutMs: 100 }
    expect(await log.runLogStart({ title: 't', projectPath: '/fx/proj-a', store: f }, c.io)).toBe(75)
    expect(c.err.join('')).toContain(`${f}.lock`)
    expect(c.out).toEqual([])
  })

  it('a report log over the size cap exits 1 with a clear message instead of being read whole under the lock', async () => {
    const f = store()
    const { taskID } = await start(f)
    const before = readFileSync(f, 'utf8')
    const c = capture()
    c.io.lock = { maxReadBytes: 50 }
    expect(await log.runLogReport({ taskId: taskID, summary: 'more', store: f, projectPath: '/fx/proj-a' }, c.io)).toBe(1)
    expect(c.err.join('')).toMatch(/^sessiontrace log: the work log .* is too large to check safely/)
    expect(readFileSync(f, 'utf8')).toBe(before)
    expect(log.EXIT_CODES).toMatch(/too large/)
  })

  it('a directory as the store exits 1 with the not-a-regular-file line instead of throwing', async () => {
    const dir = mkTmp('tt-log-isdir-')
    const c = capture()
    const code = await log.runLogStart({ title: 't', projectPath: '/fx/proj-a', store: dir }, c.io)
    expect(code).toBe(1)
    expect(c.err.join('')).toBe('sessiontrace log: report log path is not a regular file\n')
    expect(c.out).toEqual([])
  })
})

describe('log registration', () => {
  function program(): Command {
    const p = new Command().exitOverride()
    log.register(p)
    return p
  }

  it('log start/report/archive/init are registered and the help documents the exit codes', () => {
    const logCmd = program().commands.find((c) => c.name() === 'log')!
    expect(logCmd.commands.map((c) => c.name()).sort()).toEqual(['archive', 'init', 'report', 'start'])
    let help = ''
    logCmd.configureOutput({ writeOut: (t) => { help += t } })
    logCmd.outputHelp()
    for (const code of ['0', '1', '2', '3', '75']) expect(help).toMatch(new RegExp(`\\b${code}\\b`))
    expect(help).toContain('Exit codes')
  })

  it('runs through commander: a missing option sets exit code 2, success leaves it alone', async () => {
    const f = store()
    const out: string[] = []
    const realWrite = process.stdout.write
    const realErr = process.stderr.write
    process.stdout.write = ((s: string) => { out.push(String(s)); return true }) as typeof process.stdout.write
    process.stderr.write = (() => true) as typeof process.stderr.write
    try {
      await program().parseAsync(['node', 'tt', 'log', 'start', '--store', f])
      expect(process.exitCode).toBe(2)
      process.exitCode = undefined
      await program().parseAsync(['node', 'tt', 'log', 'start', '--title', 'via commander', '--project-path', '/fx/proj-a', '--store', f])
    } finally {
      process.stdout.write = realWrite
      process.stderr.write = realErr
    }
    expect(process.exitCode).toBeUndefined()
    expect(lines(f)).toHaveLength(1)
    expect(JSON.parse(out.join('')).store).toBe(f)
  })

  it('the log command skips the global config and currency setup, other commands do not', () => {
    const p = program()
    p.command('report').action(() => undefined)
    const logStart = p.commands.find((c) => c.name() === 'log')!.commands.find((c) => c.name() === 'start')!
    expect(log.skipsGlobalSetup(logStart)).toBe(true)
    expect(log.skipsGlobalSetup(p.commands.find((c) => c.name() === 'report')!)).toBe(false)
  })
})
