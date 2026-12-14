import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService } from './service.js'
import { appendEvent } from './store.js'
import { RECAP_STORE_FILE } from './recap-store.js'
import type { RecapExec } from './recap-cli.js'
import type { DayPayload, WeekPayload } from './types.js'
import { fixtureDeps, fixtureTmpRoots, FIXTURE_CLAUDE_DIR } from '../__fixtures__/worklog/fixture-deps.js'

const DATE = '2026-09-30'
const MONDAY = '2026-09-28'
const HOUR = 3_600_000
let prevTz: string | undefined
const made: string[] = []

beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

function mk(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

interface Stub { exec: RecapExec; calls: Array<{ file: string; args: string[] }>; maxActive: () => number }

/** Answers `reply()` (a string, or an Error to fail with) asynchronously, like a real CLI would. */
function stub(reply: () => string | Error = () => 'Fixed the login flow.'): Stub {
  const calls: Stub['calls'] = []
  let active = 0
  let max = 0
  const exec: RecapExec = (file, args, _opts, cb) => {
    calls.push({ file, args: [...args] })
    active++
    max = Math.max(max, active)
    setImmediate(() => {
      active--
      const r = reply()
      if (r instanceof Error) cb(r, '', '')
      else cb(null, r, '')
    })
    return undefined
  }
  return { exec, calls, maxActive: () => max }
}

/** Like `stub`, but no run ends until `release()`: a recap that is still queued or running at the moment of a request. */
function gated(): Stub & { release: () => void } {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const base = stub()
  const exec: RecapExec = (file, args, opts, cb) => {
    void gate.then(() => base.exec(file, args, opts, cb))
    return undefined
  }
  return { ...base, exec, release }
}

function recapDeps(s: Stub, over: Parameters<typeof fixtureDeps>[0] = {}) {
  return fixtureDeps({ recapCli: 'claude', recapExec: s.exec, recapCwd: join(mk('tt-recap-cwd-'), 'cwd'), ...over })
}

/** A reported task (a report needs its task.started first or it is dropped as an orphan). */
async function reportTask(file: string, id: string, path: string, title: string, summary: string, minute: number): Promise<void> {
  const project = { name: path.split('/').pop()!, path }
  await appendEvent(file, { taskID: id, timestamp: new Date(2026, 8, 30, 12, minute).toISOString(), kind: 'task.started', project, taskTitle: title, source: { tool: 'claude' } })
  await appendEvent(file, { taskID: id, timestamp: new Date(2026, 8, 30, 12, minute, 30).toISOString(), kind: 'task.reported', project, source: { tool: 'claude' }, summary })
}

const projA = (d: DayPayload) => d.projects.find((p) => p.project.key === '/fx/proj-a')!
const projB = (d: DayPayload) => d.projects.find((p) => p.project.key === '/fx/proj-b')!

describe('day recaps', () => {
  it('first request for a finished day is pending, the next is ready with the CLI sentence', async () => {
    const s = stub()
    const svc = createWorklogService(recapDeps(s), { background: false })
    const first = await svc.day(DATE, [])
    expect(first.partial).toBe(false)
    expect(projA(first).recap).toEqual({ status: 'pending' })
    await svc.settled()
    const second = await svc.day(DATE, [])
    expect(projA(second).recap).toEqual({ status: 'ready', text: 'Fixed the login flow.', cli: 'claude' })
    expect(s.calls).toHaveLength(1)
    expect(s.calls[0]!.file).toBe('claude')
    const prompt = s.calls[0]!.args.at(-1)!
    expect(prompt).toContain('- Fix login')
    // proj-b only has a first-prompt title: never sent, so it has nothing to recap.
    expect(prompt).not.toContain('Fix the login bug')
    expect(projB(second).recap).toEqual({ status: 'unavailable', reason: 'no titled tasks to summarize' })
    // A third request is served from the cache: no new run.
    await svc.day(DATE, [])
    await svc.settled()
    expect(s.calls).toHaveLength(1)
    svc.close()
  })

  it('today never recapped', async () => {
    const s = stub()
    const today = new Date(2026, 8, 30, 12, 0).getTime()
    const svc = createWorklogService(recapDeps(s, { now: () => today }), { background: false })
    const day = await svc.day(DATE, [])
    await svc.settled()
    expect(day.projects.map((p) => p.recap)).toEqual([{ status: 'none' }, { status: 'none' }])
    expect(s.calls).toEqual([])
    svc.close()
  })

  it('no CLI: unavailable with a reason, nothing spawned', async () => {
    const s = stub()
    const svc = createWorklogService(recapDeps(s, { recapCli: null }))
    const day = await svc.day(DATE, [])
    expect(projA(day).recap).toEqual({ status: 'unavailable', reason: 'no claude or cursor-agent on PATH (or recaps are off)' })
    expect(s.calls).toEqual([])
    svc.close()
  })

  it('hidden projects never start a run', async () => {
    const s = stub()
    const svc = createWorklogService(recapDeps(s), { background: false })
    await svc.day(DATE, ['/fx/proj-a'])
    await svc.settled()
    expect(s.calls).toEqual([])
    svc.close()
  })

  it('failure cached 6h then retried', async () => {
    let now = new Date(2026, 9, 1, 10, 0).getTime()
    let fail = true
    const s = stub(() => (fail ? new Error('cli exploded at /secret/path') : 'Recovered.'))
    const svc = createWorklogService(recapDeps(s, { now: () => now }), { background: false })
    const firstDay = await svc.day(DATE, [])
    expect(firstDay.partial).toBe(false)
    expect(projA(firstDay).recap).toEqual({ status: 'pending' })
    await svc.settled()
    const failed = projA(await svc.day(DATE, [])).recap
    expect(failed).toEqual({ status: 'failed', reason: 'recap CLI failed' })
    expect(JSON.stringify(failed)).not.toContain('secret')
    now += 5 * HOUR
    expect(projA(await svc.day(DATE, [])).recap.status).toBe('failed')
    await svc.settled()
    expect(s.calls).toHaveLength(1)
    now += HOUR + 1000
    fail = false
    expect(projA(await svc.day(DATE, [])).recap).toEqual({ status: 'pending' })
    await svc.settled()
    expect(projA(await svc.day(DATE, [])).recap).toMatchObject({ status: 'ready', text: 'Recovered.' })
    expect(s.calls).toHaveLength(2)
    svc.close()
  })

  it('output with an invented number is cached as failed and never shown', async () => {
    const s = stub(() => 'Closed 12 tickets.')
    const svc = createWorklogService(recapDeps(s), { background: false })
    await svc.day(DATE, [])
    await svc.settled()
    const recap = projA(await svc.day(DATE, [])).recap
    expect(recap).toEqual({ status: 'failed', reason: 'recap rejected: invented number' })
    svc.close()
  })

  it('new report changes signature, pending again', async () => {
    const s = stub()
    const file = join(mk('tt-recap-log-'), 'events.jsonl')
    const svc = createWorklogService(recapDeps(s, { reportLogFile: file }), { background: false })
    await svc.day(DATE, [])
    await svc.settled()
    expect(projA(await svc.day(DATE, [])).recap.status).toBe('ready')
    await reportTask(file, 'r1', '/fx/proj-a', 'Reported work', 'Added the audit trail', 0)
    // The page polls status.json, which is what notices the changed log.
    await svc.status()
    expect(projA(await svc.day(DATE, [])).recap).toEqual({ status: 'pending' })
    await svc.settled()
    expect(projA(await svc.day(DATE, [])).recap.status).toBe('ready')
    expect(s.calls).toHaveLength(2)
    expect(s.calls[1]!.args.at(-1)).toContain('- Added the audit trail')
    svc.close()
  })

  it('the cache survives a new service on the same cache dir (no second run)', async () => {
    const s = stub()
    const cacheDir = mk('tt-recap-cache-')
    const a = createWorklogService(recapDeps(s, { cacheDir }), { background: false })
    await a.day(DATE, [])
    await a.settled()
    a.close()
    const b = createWorklogService(recapDeps(s, { cacheDir }), { background: false })
    expect(projA(await b.day(DATE, [])).recap.status).toBe('ready')
    expect(s.calls).toHaveLength(1)
    expect(existsSync(join(cacheDir, RECAP_STORE_FILE))).toBe(true)
    expect(readFileSync(join(cacheDir, RECAP_STORE_FILE), 'utf8')).not.toContain('Fix the login bug')
    b.close()
  })
})

describe('week recaps (a read-only peek: opening Week never starts a run)', () => {
  const row = (w: WeekPayload) => w.days.find((d) => d.date === DATE)!
  const PEEK = 'open the day to generate its recap'

  it('uncached project-days show titles with unavailable wording and start nothing; once the day was opened the row is ready', async () => {
    const s = gated()
    const svc = createWorklogService(recapDeps(s), { background: false })
    const first = await svc.week(MONDAY, [])
    // Only eligible title kinds are shown when any exist (proj-b has only a raw first-prompt title).
    expect(row(first).recap).toEqual({ status: 'unavailable', reason: PEEK, titles: ['Fix login'] })
    await svc.settled()
    expect(s.calls).toEqual([])
    // Finished day opened: the run is queued, the Week row says pending (the page polls), then ready.
    await svc.day(DATE, [])
    expect(row(await svc.week(MONDAY, [])).recap).toEqual({ status: 'pending', titles: ['Fix login'] })
    s.release()
    await svc.settled()
    const second = await svc.week(MONDAY, [])
    expect(row(second).recap).toEqual({ status: 'ready', text: 'Fixed the login flow.', titles: ['Fix login'] })
    expect(second.days.filter((d) => d.date !== DATE).every((d) => d.recap?.status === 'none')).toBe(true)
    expect(s.calls).toHaveLength(1)
    svc.close()
  })

  it('no CLI: unavailable with the reason and the titles', async () => {
    const svc = createWorklogService(recapDeps(stub(), { recapCli: null }))
    const w = await svc.week(MONDAY, [])
    expect(row(w).recap).toEqual({ status: 'unavailable', reason: 'no claude or cursor-agent on PATH (or recaps are off)', titles: ['Fix login'] })
    svc.close()
  })

  it('titles fall back to the raw titles when no project of the day has an eligible one', async () => {
    const svc = createWorklogService(recapDeps(stub(), { recapCli: null, claudeDir: FIXTURE_CLAUDE_DIR }))
    const w = await svc.week(MONDAY, ['/fx/proj-a'])
    expect(row(w).recap).toMatchObject({ titles: ['Fix the login bug'] })
    svc.close()
  })

  it('a week with more than 20 uncached project-days starts zero runs and yesterday still gets its runs', async () => {
    const file = join(mk('tt-recap-weekcap-'), 'events.jsonl')
    for (let i = 0; i < 30; i++) await reportTask(file, `w${i}`, `/fx/wk-${i}`, `Week task ${i}`, 'work', i)
    const s = stub()
    const svc = createWorklogService(recapDeps(s, { reportLogFile: file }), { background: false })
    for (let i = 0; i < 3; i++) {
      await svc.week(MONDAY, [])
      await svc.settled()
    }
    expect(s.calls).toEqual([])
    const day = await svc.day(DATE, [])
    expect(day.projects.some((p) => p.recap.status === 'pending')).toBe(true)
    await svc.settled()
    expect(s.calls).toHaveLength(20)
    svc.close()
  })

  it('insights never start a run', async () => {
    const s = stub()
    const svc = createWorklogService(recapDeps(s), { background: false })
    await svc.insights('30', undefined, [])
    await svc.settled()
    expect(s.calls).toEqual([])
    svc.close()
  })
})

describe('PP-7 and the day memo', () => {
  /** Deep copy with every `recap` key removed (and the background indexing progress, which moves with time, not with recaps). */
  const strip = <T>(v: T): unknown => JSON.parse(JSON.stringify(v, (k, val: unknown) => (k === 'recap' || k === 'indexing' ? undefined : val)))

  it('payloads are deep-equal after deleting recap keys whether the runner answers, throws or is off', async () => {
    // Same Cursor paths in every variant: the diagnostics name them.
    const base = fixtureDeps()
    const same = { cursorStateDb: base.cursorStateDb, cursorTrackingDb: base.cursorTrackingDb, cursorBaseDir: base.cursorBaseDir }
    const baseline = createWorklogService(recapDeps(stub(), { recapCli: null, ...same }))
    await baseline.settled()
    const wantDay = strip(await baseline.day(DATE, []))
    const wantWeek = strip(await baseline.week(MONDAY, []))
    baseline.close()
    const variants: Array<[string, Stub, boolean]> = [
      ['ok', stub(), true],
      ['throw', stub(() => new Error('nope')), true],
      ['off', stub(), false],
    ]
    for (const [name, s, withCli] of variants) {
      const svc = createWorklogService(recapDeps(s, { recapCli: withCli ? 'claude' : null, ...same }))
      await svc.settled()
      for (let i = 0; i < 3; i++) {
        expect(strip(await svc.day(DATE, [])), `${name} day #${i}`).toEqual(wantDay)
        expect(strip(await svc.week(MONDAY, [])), `${name} week #${i}`).toEqual(wantWeek)
        await svc.settled()
      }
      svc.close()
    }
  })

  it('a cached (memoized) past day does not freeze a pending recap: pending then ready is visible on the next poll', async () => {
    const s = gated()
    const svc = createWorklogService(recapDeps(s), { background: false })
    // Warm the week memo first, so the day is served from it when the recap turns ready.
    expect(row(await svc.week(MONDAY, [])).recap?.status).toBe('unavailable')
    expect((projA(await svc.day(DATE, [])).recap).status).toBe('pending')
    expect(row(await svc.week(MONDAY, [])).recap?.status).toBe('pending')
    s.release()
    await svc.settled()
    expect(row(await svc.week(MONDAY, [])).recap?.status).toBe('ready')
    expect(projA(await svc.day(DATE, [])).recap.status).toBe('ready')
    svc.close()
  })

  function row(w: WeekPayload) {
    return w.days.find((d) => d.date === DATE)!
  }
})

describe('limits', () => {
  it('a flood of requests spawns at most one run at a time and at most 20 runs per hour', async () => {
    const file = join(mk('tt-recap-flood-'), 'events.jsonl')
    for (let i = 0; i < 30; i++) await reportTask(file, `f${i}`, `/fx/flood-${i}`, `Flood task ${i}`, 'work', i)
    const s = stub()
    const svc = createWorklogService(recapDeps(s, { reportLogFile: file }), { background: false })
    let capped = 0
    for (let i = 0; i < 60; i++) {
      const day = await svc.day(DATE, [])
      capped = day.projects.filter((p) => p.recap.status === 'failed' && p.recap.reason.includes('limit')).length
      if (i % 10 === 0) await new Promise((r) => setImmediate(r))
    }
    await svc.settled()
    expect(s.maxActive()).toBe(1)
    expect(s.calls).toHaveLength(20)
    expect(capped).toBeGreaterThan(0)
    const reasons = (await svc.day(DATE, [])).projects.flatMap((p) => (p.recap.status === 'failed' && p.recap.reason.includes('limit') ? [p.recap.reason] : []))
    // Nothing retries by itself: the text must not promise it.
    expect(reasons[0]).toBe('hourly recap limit reached, reload later to retry')
    svc.close()
  })
})

describe('recap cwd exclusion', () => {
  it('recap cwd sessions are excluded', async () => {
    const claudeDir = mk('tt-recap-claude-')
    cpSync(FIXTURE_CLAUDE_DIR, claudeDir, { recursive: true })
    const recapCwd = join(mk('tt-recap-cwd-excl-'), 'worklog-recap-cwd')
    mkdirSync(join(claudeDir, 'projects', '-recap'), { recursive: true })
    writeFileSync(join(claudeDir, 'projects', '-recap', 'r.jsonl'), JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: recapCwd, sessionId: 'r', message: { role: 'user', content: 'Reply with the single word OK' } }) + '\n')
    // tmpDirs is empty: the recap-cwd rule, not the temp-dir rule, must be what excludes it.
    const day = await createWorklogService(fixtureDeps({ claudeDir, tmpDirs: [], recapCwd })).day(DATE, [])
    expect(day.projects.map((p) => p.project.key)).toEqual(['/fx/proj-a', '/fx/proj-b'])
    expect(day.diagnostics.excludedProjects).toBe(1)
    // Control: with the rule pointing elsewhere the same session shows up.
    const control = await createWorklogService(fixtureDeps({ claudeDir, tmpDirs: [], recapCwd: join(recapCwd, 'elsewhere') })).day(DATE, [])
    expect(control.projects.map((p) => p.project.key)).toContain(recapCwd)
  })
})
