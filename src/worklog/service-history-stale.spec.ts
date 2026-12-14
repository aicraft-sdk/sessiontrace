import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createWorklogService, type WorklogService } from './service.js'
import { createHistory } from './service-history.js'
import { createReportReader } from './service-reports.js'
import type { CollectResult, SourceCollector } from './service-sources.js'
import type { SourceSession } from './types.js'
import { fixtureDeps, fixtureProbe, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import { at, newClaudeDir, writeTranscript } from '../__fixtures__/worklog/claude-gen.js'

// Regression (doubt review P5): the memo is keyed by the change stamp, but the Claude data came from a directory listing
// that can be up to LIST_TTL_MS old. A request right after a change then stored the OLD result as stable under the NEW stamp,
// and Week/Insights kept a stale past day until the stamp moved again. Past days must reflect the sources once the stamp moved.
const made: string[] = []
let prevTz: string | undefined
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

const MIN = 60_000
const OLD_DAY = '2026-09-12'
const MONDAY = '2026-09-07'
const baseNow = at('2026-10-01', 10)

function setup() {
  const claudeDir = newClaudeDir(made)
  const clock = { t: baseNow }
  writeTranscript(claudeDir, '/fx/proj-a', 'base', [at('2026-09-14', 9, 0), at('2026-09-14', 9, 20)])
  const svc = createWorklogService(fixtureDeps({ claudeDir, now: () => clock.t, probe: fixtureProbe }), { background: false })
  return { claudeDir, clock, svc }
}

async function warm(svc: WorklogService): Promise<void> {
  // The first requests settle the stamp (Cursor-not-found state); two more fill the memo.
  for (let i = 0; i < 3; i++) {
    await svc.week(MONDAY, [])
    await svc.insights('30', undefined, [])
  }
}

async function expectAgreement(svc: WorklogService, expectedMs: number, soloInInsights: number): Promise<void> {
  const week = await svc.week(MONDAY, [])
  const day = await svc.day(OLD_DAY, [])
  const cell = week.days.find((d) => d.date === OLD_DAY)!
  expect(cell.activeMs).toBe(expectedMs)
  expect(day.activeMs).toBe(expectedMs)
  expect(week.partial).toBe(false)
  const ins = await svc.insights('30', undefined, [])
  expect(ins.byProject.find((p) => p.project.key === '/fx/solo')?.activeMs ?? 0).toBe(soloInInsights)
}

describe('past-day memo vs a cached directory listing', () => {
  it('a transcript added within the listing TTL shows in Week, Day and Insights', async () => {
    const { claudeDir, clock, svc } = setup()
    await warm(svc)
    await expectAgreement(svc, 0, 0)
    writeTranscript(claudeDir, '/fx/solo', 'solo-new', [at(OLD_DAY, 9, 0), at(OLD_DAY, 9, 40)])
    clock.t += 1000 // well inside LIST_TTL_MS
    await svc.status()
    await svc.week(MONDAY, [])
    for (const dt of [6000, 150_000]) {
      clock.t += dt
      await expectAgreement(svc, 45 * MIN, 45 * MIN)
    }
    svc.close()
  })

  it('a transcript deleted within the listing TTL disappears from Week, Day and Insights', async () => {
    const { claudeDir, clock, svc } = setup()
    writeTranscript(claudeDir, '/fx/solo', 'solo-old', [at(OLD_DAY, 9, 0), at(OLD_DAY, 9, 40)])
    await warm(svc)
    await expectAgreement(svc, 45 * MIN, 45 * MIN)
    unlinkSync(join(claudeDir, 'projects', '-fx-solo', 'solo-old.jsonl'))
    clock.t += 1000
    await svc.status()
    await svc.week(MONDAY, [])
    for (const dt of [6000, 150_000]) {
      clock.t += dt
      await expectAgreement(svc, 0, 0)
    }
    svc.close()
  })

  it('the day view right after a change already reflects it (same freshness rule as the week)', async () => {
    const { claudeDir, clock, svc } = setup()
    await warm(svc)
    await svc.day(OLD_DAY, [])
    writeTranscript(claudeDir, '/fx/solo', 'solo-new', [at(OLD_DAY, 9, 0), at(OLD_DAY, 9, 40)])
    clock.t += 1000
    await svc.status() // the page polls it: the stamp moved
    expect((await svc.day(OLD_DAY, [])).activeMs).toBe(45 * MIN)
    svc.close()
  })
})

describe('the memo is only written from data read after the stamp was observed', () => {
  const session = (n: number): SourceSession => ({
    source: 'claude', sessionId: 's', project: { key: '/fx/p', name: 'p', path: '/fx/p' }, title: 't', titleKind: 'fallback',
    points: Array.from({ length: n }, (_, i) => at('2026-09-15', 10, i)),
  })
  const collectOf = (sessions: SourceSession[], listedAt: number | undefined): CollectResult => ({
    sessions, excluded: 0, partial: false, excludedKeys: [], general: [],
    sources: { claude: { found: true }, cursor: { found: false, reason: 'x' }, report: { found: false, reason: 'x' } },
    indexing: { done: true, percent: 100 }, reportLogStat: { state: 'absent' }, ...(listedAt !== undefined ? { listedAt } : {}),
  })

  function build(listedAtOf: (now: number) => number | undefined) {
    const deps = fixtureDeps()
    const real = createReportReader(deps)
    const windows: number[] = []
    const seen: Array<number | undefined> = []
    const sources: SourceCollector = {
      status: async () => ({ stamp: 'S1' } as never),
      collect: async (_w, opts) => { seen.push(opts?.minListedAt); return collectOf([session(10)], listedAtOf(deps.now())) },
      settled: async () => undefined, flush() {}, close() {},
    }
    const reports = { ...real, mergeDays: (s: SourceSession[], days: Array<{ start: number; end: number }>, now: number, stat: never) => { windows.push(days.length); return real.mergeDays(s, days, now, stat) } }
    return { history: createHistory({ deps, sources, reports: reports as never }), windows, seen, deps }
  }

  it('a listing older than the stamp observation is not memoized', async () => {
    const { history, windows } = build((now) => now - 10_000)
    await history.week('2026-09-14', [])
    await history.week('2026-09-14', [])
    expect(windows).toEqual([7, 7])
  })

  it('a listing taken at or after the observation is memoized', async () => {
    const { history, windows } = build((now) => now)
    await history.week('2026-09-14', [])
    await history.week('2026-09-14', [])
    expect(windows).toEqual([7, 0])
  })

  it('every collect is told the oldest listing it may use (the moment the stamp was first observed)', async () => {
    const { history, seen, deps } = build((now) => now)
    await history.week('2026-09-14', [])
    await history.week('2026-09-14', [])
    expect(seen).toEqual([deps.now(), deps.now()])
  })
})
