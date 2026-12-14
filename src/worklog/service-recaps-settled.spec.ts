import { describe, it, expect, afterEach, afterAll, beforeAll } from 'vitest'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService, type WorklogService } from './service.js'
import { readClaudeFile } from './sources/claude.js'
import { RECAP_STORE_FILE, createRecapStore } from './recap-store.js'
import type { CollectorOptions } from './service-sources.js'
import type { RecapExec } from './recap-cli.js'
import type { DayPayload, WeekPayload } from './types.js'
import { fixtureDeps, fixtureNow, fixtureTmpRoots, FIXTURE_CLAUDE_DIR } from '../__fixtures__/worklog/fixture-deps.js'

// Phase 3 gate (Decision 8): a recap is queued only for a settled day. `partial` always blocks; a global
// `indexing.done === false` blocks for at most 120 s per day|project key. Deterministic seams: a readClaude that
// blocks on a test-controlled promise for chosen files (partial: a file the day window lists; indexing: a file
// only the background pass lists), an injected deps.now for the cap. Real services, stub exec.

const DATE = '2026-09-30'
const MONDAY = '2026-09-28'
const WAITING = { status: 'unavailable', reason: 'waiting for older history to finish loading' }
const NO_CLI = { status: 'unavailable', reason: 'no claude or cursor-agent on PATH (or recaps are off)' }
const NO_INPUT = { status: 'unavailable', reason: 'no titled tasks to summarize' }
const PEEK = { status: 'unavailable', reason: 'open the day to generate its recap' }
const CAP_MS = 120_000
const made: string[] = []
const open: Array<() => void> = []
let prevTz: string | undefined

beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterEach(() => {
  for (const f of open.splice(0)) f()
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

const mk = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
const projA = (d: DayPayload) => d.projects.find((p) => p.project.key === '/fx/proj-a')!
const projB = (d: DayPayload) => d.projects.find((p) => p.project.key === '/fx/proj-b')!

/**
 * The fixture transcripts plus two files that hold no activity of the day: `ancient.jsonl` (mtime 2020: out of every day
 * listing, only the background pass reads it) and `-zz-late/late.jsonl` (listed for the day, sorted after the fixture files:
 * a read that blocks there leaves the earlier files read and the day partial).
 */
function claudeDir(): string {
  const dir = mk('tt-settled-claude-')
  cpSync(FIXTURE_CLAUDE_DIR, dir, { recursive: true })
  mkdirSync(join(dir, 'projects', '-fx-proj-a'), { recursive: true })
  const ancient = join(dir, 'projects', '-fx-proj-a', 'ancient.jsonl')
  writeFileSync(ancient, JSON.stringify({ type: 'user', timestamp: '2020-01-01T09:00:00+01:00', cwd: '/fx/proj-a', sessionId: 'ancient', message: { role: 'user', content: 'ancient' } }) + '\n')
  utimesSync(ancient, new Date(2020, 0, 1), new Date(2020, 0, 1))
  mkdirSync(join(dir, 'projects', '-zz-late'), { recursive: true })
  writeFileSync(join(dir, 'projects', '-zz-late', 'late.jsonl'), JSON.stringify({ type: 'user', timestamp: '2020-01-01T09:00:00+01:00', cwd: '/fx/zz-late', sessionId: 'late', message: { role: 'user', content: 'late' } }) + '\n')
  return dir
}

interface Stub { exec: RecapExec; calls: string[] }
function stub(): Stub {
  const calls: string[] = []
  const exec: RecapExec = (file, args, _opts, cb) => {
    calls.push(`${file} ${args.at(-1) ?? ''}`)
    setImmediate(() => cb(null, 'Fixed the login flow.', ''))
    return undefined
  }
  return { exec, calls }
}

type State = 'partial' | 'indexing' | 'settled'

/** A service in the wanted state. partial: late.jsonl (listed for the day, read last) blocks past a 600 ms inline budget; indexing: only ancient.jsonl blocks (the day itself is complete). */
function build(state: State, s: Stub, over: Parameters<typeof fixtureDeps>[0] = {}, dir = claudeDir()): WorklogService {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const block = (suffix: string): CollectorOptions['readClaude'] => async (file) => {
    if (file.endsWith(suffix)) await gate
    return readClaudeFile(file)
  }
  const deps = fixtureDeps({ recapCli: 'claude', recapExec: s.exec, recapCwd: join(mk('tt-settled-cwd-'), 'cwd'), claudeDir: dir, ...over })
  const svc =
    state === 'settled' ? createWorklogService(deps, { background: false })
    : state === 'partial' ? createWorklogService(deps, { inlineBudgetMs: 600, readClaude: block('late.jsonl') })
    : createWorklogService(deps, { readClaude: block('ancient.jsonl') })
  open.push(() => { release(); svc.close() })
  return svc
}

describe('the settled gate', () => {
  it('cli null and no-input reasons are returned whatever the indexing state (partial, indexing, settled)', async () => {
    for (const state of ['partial', 'indexing', 'settled'] as const) {
      const off = stub()
      const a = await build(state, off, { recapCli: null }).day(DATE, [])
      expect(projA(a).recap, `${state} cli null`).toEqual(NO_CLI)
      const s = stub()
      const day = await build(state, s).day(DATE, [])
      expect(day.partial, `${state} partial flag`).toBe(state === 'partial')
      expect(day.diagnostics.indexing.done, `${state} indexing flag`).toBe(state === 'settled')
      // proj-b only has a first-prompt title: nothing to summarize, whatever the state.
      expect(projB(day).recap, `${state} no input`).toEqual(NO_INPUT)
      await tick()
      expect([...off.calls, ...s.calls], `${state} calls`).toEqual([])
    }
  })

  it('week peek keeps the open-the-day reason while unsettled', async () => {
    for (const state of ['partial', 'indexing'] as const) {
      const s = stub()
      const w: WeekPayload = await build(state, s).week(MONDAY, [])
      const row = w.days.find((d) => d.date === DATE)!
      expect(row.recap, state).toMatchObject(PEEK)
      await tick()
      expect(s.calls, state).toEqual([])
    }
  })

  it('a partial day queues no run', async () => {
    const s = stub()
    const svc = build('partial', s)
    const day = await svc.day(DATE, [])
    expect(day.partial).toBe(true)
    expect(projA(day).recap).toEqual(WAITING)
    for (let i = 0; i < 5; i++) await tick()
    expect(s.calls).toEqual([])
    expect(projA(await svc.day(DATE, [])).recap).toEqual(WAITING)
  })

  it('indexing not done queues no run before 120 s', async () => {
    let now = fixtureNow()
    const s = stub()
    const svc = build('indexing', s, { now: () => now })
    const first = await svc.day(DATE, [])
    expect(first.partial).toBe(false)
    expect(first.diagnostics.indexing.done).toBe(false)
    expect(projA(first).recap).toEqual(WAITING)
    now += CAP_MS - 1_000
    expect(projA(await svc.day(DATE, [])).recap).toEqual(WAITING)
    for (let i = 0; i < 5; i++) await tick()
    expect(s.calls).toEqual([])
  })

  it('indexing still not done after 120 s: a non-partial day queues once', async () => {
    let now = fixtureNow()
    const s = stub()
    const svc = build('indexing', s, { now: () => now })
    expect(projA(await svc.day(DATE, [])).recap).toEqual(WAITING)
    now += CAP_MS
    const open1 = await svc.day(DATE, [])
    expect(open1.partial).toBe(false)
    expect(open1.diagnostics.indexing.done).toBe(false)
    expect(projA(open1).recap).toEqual({ status: 'pending' })
    while (s.calls.length < 1) await tick()
    await tick()
    expect(projA(await svc.day(DATE, [])).recap).toMatchObject({ status: 'ready', text: 'Fixed the login flow.' })
    expect(s.calls).toHaveLength(1)
  })

  it('a partial day never queues, even after 120 s', async () => {
    let now = fixtureNow()
    const s = stub()
    const svc = build('partial', s, { now: () => now })
    expect(projA(await svc.day(DATE, [])).recap).toEqual(WAITING)
    now += 10 * CAP_MS
    const late = await svc.day(DATE, [])
    expect(late.partial).toBe(true)
    expect(projA(late).recap).toEqual(WAITING)
    for (let i = 0; i < 5; i++) await tick()
    expect(s.calls).toEqual([])
  })

  it('a matching cached recap is still served while unsettled', async () => {
    const cacheDir = mk('tt-settled-cache-')
    const dir = claudeDir()
    const s = stub()
    const settled = build('settled', s, { cacheDir }, dir)
    await settled.day(DATE, [])
    await settled.settled()
    expect(projA(await settled.day(DATE, [])).recap).toMatchObject({ status: 'ready' })
    expect(s.calls).toHaveLength(1)
    for (const state of ['partial', 'indexing'] as const) {
      const again = await build(state, s, { cacheDir }, dir).day(DATE, [])
      expect(projA(again).recap, state).toEqual({ status: 'ready', text: 'Fixed the login flow.', cli: 'claude' })
    }
    expect(s.calls).toHaveLength(1)
  })

  it('once settled: pending, then ready, one exec call', async () => {
    const s = stub()
    const svc = build('settled', s)
    const first = await svc.day(DATE, [])
    expect(first.partial).toBe(false)
    expect(projA(first).recap).toEqual({ status: 'pending' })
    await svc.settled()
    expect(projA(await svc.day(DATE, [])).recap).toEqual({ status: 'ready', text: 'Fixed the login flow.', cli: 'claude' })
    expect(s.calls).toHaveLength(1)
  })

  it('a v1-signature store entry is re-run once, then served', async () => {
    const cacheDir = mk('tt-settled-v1-')
    const s = stub()
    // The pre-P3 signature of proj-a's day: v1, no project name, inputs clipped, sorted and cut.
    const v1 = createHash('sha256').update(JSON.stringify({ v: 1, cli: 'claude', date: DATE, projectKey: '/fx/proj-a', inputs: ['Fix login'] })).digest('hex')
    createRecapStore(join(cacheDir, RECAP_STORE_FILE)).set(`${DATE}|/fx/proj-a`, { signature: v1, cli: 'claude', text: 'Old sentence.' })
    const svc = build('settled', s, { cacheDir })
    expect(projA(await svc.day(DATE, [])).recap).toEqual({ status: 'pending' })
    await svc.settled()
    expect(projA(await svc.day(DATE, [])).recap).toEqual({ status: 'ready', text: 'Fixed the login flow.', cli: 'claude' })
    await svc.day(DATE, [])
    await svc.settled()
    expect(s.calls).toHaveLength(1)
  })
})
