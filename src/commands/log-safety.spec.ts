import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoreForeignOwnerError, StoreNotRegularError } from '../worklog/store-protocol.js'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// `tokentracker log` must stay harmless under hostile or broken surroundings: a symlinked --store, a broken stderr.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_LOG_SOURCE', 'TZ', ...DATA_PATH_ENV_KEYS] as const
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
  process.env['HOME'] = mkTmp('tt-logs-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-logs-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-logs-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-logs-claude-')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-logs-envlog-'), 'events.jsonl')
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
afterEach(() => { process.exitCode = exitCodeBefore })

interface Capture { io: import('./log.js').LogIo; out: string[]; err: string[] }
function capture(stderr?: (s: string) => void): Capture {
  const out: string[] = []
  const err: string[] = []
  return {
    out, err,
    io: {
      stdout: (s) => out.push(s), stderr: stderr ?? ((s) => err.push(s)), env: {}, cwd: () => '/', now: () => new Date('2026-10-01T09:00:00.000Z'), pathExists: () => true,
      exclude: () => ({ home: '/fx-home', tmpDirs: ['/fx-tmp'], recapCwd: '/fx-cache/worklog-recap-cwd', extra: [] }),
    },
  }
}

describe('log with a symlinked --store', () => {
  it('start refuses (exit 1, one clear line) and leaves the symlink target untouched', async () => {
    const d = mkTmp('tt-logs-link-')
    const victim = join(d, 'bashrc')
    writeFileSync(victim, 'export A=1\n')
    chmodSync(victim, 0o644)
    const store = join(d, 'evil.jsonl')
    symlinkSync(victim, store)
    const c = capture()
    expect(await log.runLogStart({ title: 'T', projectPath: '/fx/proj-a', store }, c.io)).toBe(1)
    expect(c.err.join('')).toBe('tokentracker log: report log path is a symbolic link; refusing to follow\n')
    expect(c.out).toEqual([])
    expect(readFileSync(victim, 'utf8')).toBe('export A=1\n')
    expect(statSync(victim).mode & 0o777).toBe(0o644)
  })
})

describe('log with a store that is not a regular file', () => {
  it('start refuses a directory store with exit 1 and one clear line', async () => {
    const store = join(mkTmp('tt-logs-dirstore-'), 'events.jsonl')
    mkdirSync(store)
    const c = capture()
    expect(await log.runLogStart({ title: 'T', projectPath: '/fx/proj-a', store }, c.io)).toBe(1)
    expect(c.err.join('')).toBe('tokentracker log: report log path is not a regular file\n')
  })

  it('every refusal of a foreign-owned or non-regular store is exit 1', () => {
    const io = capture().io
    expect(log.reportFailure(new StoreNotRegularError(), io)).toBe(1)
    expect(log.reportFailure(new StoreForeignOwnerError(), io)).toBe(1)
  })
})

describe('log with a broken stderr', () => {
  const broken = (): never => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) }
  const store = (): string => join(mkTmp('tt-logs-store-'), 'worklog', 'events.jsonl')

  it('a success with a note stays exit 0 when stderr throws', async () => {
    const c = capture(broken)
    expect(await log.runLogStart({ title: 'password=hunter2', projectPath: '/fx/proj-a', store: store() }, c.io)).toBe(0)
  })

  it('an unknown task is still exit 2 and an invalid call still exit 2 when stderr throws', async () => {
    const f = store()
    expect(await log.runLogReport({ taskId: 'nope', summary: 's', projectPath: '/fx/proj-a', store: f }, capture(broken).io)).toBe(2)
    expect(await log.runLogReport({ store: f }, capture(broken).io)).toBe(2)
    expect(await log.runLogArchive({ store: f }, capture(broken).io)).toBe(2)
  })

  it('every failure kind keeps its exit code when stderr throws', () => {
    const io = capture(broken).io
    expect(log.reportFailure(Object.assign(new Error('x'), { code: 'EACCES', syscall: 'open' }), io, '/s')).toBe(1)
    expect(log.reportFailure(new Error('boom'), io)).toBe(1)
  })

  it('systemIo puts one idempotent no-op error listener on stderr and stdout', () => {
    log.systemIo()
    const once = [process.stderr.listenerCount('error'), process.stdout.listenerCount('error')]
    log.systemIo()
    expect([process.stderr.listenerCount('error'), process.stdout.listenerCount('error')]).toEqual(once)
    expect(process.stderr.listeners('error').some((l) => l.name === 'ignoreStreamError')).toBe(true)
    expect(process.stdout.listeners('error').some((l) => l.name === 'ignoreStreamError')).toBe(true)
  })
})
