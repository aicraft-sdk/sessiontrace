import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { createWorklogService, type WorklogService } from './service.js'
import { createHistory } from './service-history.js'
import { createReportReader, type ReportReader } from './service-reports.js'
import type { CollectResult, SourceCollector } from './service-sources.js'
import type { SourceSession } from './types.js'
import { appendEvent } from './store.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// Review fixes for the multi-day history: a memo that never serves a stale Doing, concurrent loads that never
// write stale cores, report diagnostics that do not depend on the memo, the all-range cap and earliest day.
const MIN = 60_000
let prevTz: string | undefined
const services: WorklogService[] = []
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  for (const s of services) s.close()
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of fixtureTmpRoots) rmSync(d, { recursive: true, force: true })
})

const local = (y: number, m: number, d: number, h = 0, min = 0): number => new Date(y, m - 1, d, h, min).getTime()
const iso = (ms: number): string => new Date(ms).toISOString()
const proj = { name: 'p', path: '/fx/proj-a' }

function make(clock: { t: number }): { svc: WorklogService; deps: ReturnType<typeof fixtureDeps> } {
  const deps = fixtureDeps({ now: () => clock.t })
  const svc = createWorklogService(deps, { background: false })
  services.push(svc)
  return { svc, deps }
}

async function warm<T>(fn: () => Promise<T>): Promise<T> {
  // The first collect settles the Cursor-not-found state (one stamp change): the memo is usable from the third request.
  await fn()
  await fn()
  return fn()
}

describe('a reported task that spans two days', () => {
  it('week.json and day.json agree on its status, and it flips to Done once 24 h after its last event passed', async () => {
    // D = Sunday 2026-09-27 (last day of the week of 09-21); the task continues on D+1.
    const clock = { t: local(2026, 9, 29, 1, 0) }
    const { svc, deps } = make(clock)
    await appendEvent(deps.reportLogFile, { taskID: 'span', timestamp: iso(local(2026, 9, 27, 23, 0)), kind: 'task.started', project: proj, taskTitle: 'Spanning', source: { tool: 'claude' } })
    await appendEvent(deps.reportLogFile, { taskID: 'span', timestamp: iso(local(2026, 9, 28, 20, 0)), kind: 'task.reported', project: proj, source: { tool: 'claude' }, summary: 'more' })
    const statusOf = async (): Promise<{ week: 'Doing' | 'Done' | 'absent'; day: string }> => {
      const w = await svc.week('2026-09-21', [])
      const d = await svc.day('2026-09-27', [])
      const task = d.projects.flatMap((p) => p.tasks).find((t) => t.id === 'report:span')
      return { week: w.shipped.some((t) => t.id === 'report:span') ? 'Done' : 'absent', day: task?.status ?? 'missing' }
    }
    await warm(() => svc.week('2026-09-21', []))
    // 5 h after the last event: Doing everywhere (shipped lists only Done tasks).
    expect(await statusOf()).toEqual({ week: 'absent', day: 'Doing' })
    clock.t = local(2026, 9, 29, 21, 0) // 25 h after the last event, nothing in the sources changed
    expect(await statusOf()).toEqual({ week: 'Done', day: 'Done' })
  })
})

describe('concurrent loads', () => {
  const emptyCollect = (sessions: SourceSession[]): CollectResult => ({
    sessions, excluded: 0, partial: false, excludedKeys: [], general: [],
    sources: { claude: { found: true }, cursor: { found: false, reason: 'x' }, report: { found: false, reason: 'x' } },
    indexing: { done: true, percent: 100 }, reportLogStat: { state: 'absent' },
  })
  const session = (n: number): SourceSession => ({
    source: 'claude', sessionId: 's', project: { key: '/fx/p', name: 'p', path: '/fx/p' }, title: 't', titleKind: 'fallback',
    points: Array.from({ length: n }, (_, i) => local(2026, 9, 15, 10, i)),
  })

  it('a slow load that read older data never overwrites what a newer load stored', async () => {
    const deps = fixtureDeps()
    let data = [session(1)]
    let stamp = 'S1'
    const sources: SourceCollector = {
      status: async () => ({ stamp } as never),
      collect: async (): Promise<CollectResult> => emptyCollect(data),
      settled: async () => undefined, flush() {}, close() {},
    }
    const real = createReportReader(deps)
    const releases: Array<() => void> = []
    let gateNext = true
    // The first merge (the slow request, which already read the old data) is held until a newer request has finished.
    const reports: ReportReader = {
      ...real,
      mergeDays: async (s, days, now, stat) => {
        const done = await real.mergeDays(s, days, now, stat)
        if (!gateNext) return done
        gateNext = false
        await new Promise<void>((resolve) => releases.push(resolve))
        return done
      },
    }
    const history = createHistory({ deps, sources, reports })
    const slow = history.week('2026-09-14', [])
    await new Promise((r) => setTimeout(r, 5))
    expect(releases).toHaveLength(1)
    data = [session(30)]
    stamp = 'S2'
    const fresh = await history.week('2026-09-14', [])
    expect(fresh.days[1]!.activeMs).toBe(34 * MIN)
    releases[0]!()
    await slow
    const after = await history.week('2026-09-14', [])
    expect(after.days[1]!.activeMs).toBe(34 * MIN)
  })
})

describe('report diagnostics do not depend on the memo', () => {
  it('sources.report.sessions is the same cold and warm', async () => {
    const clock = { t: local(2026, 10, 1, 10, 0) }
    const { svc, deps } = make(clock)
    for (const [i, day] of [10, 11, 12].entries()) {
      await appendEvent(deps.reportLogFile, { taskID: `old${i}`, timestamp: iso(local(2026, 9, day, 9, 0)), kind: 'task.started', project: proj, taskTitle: `Old ${i}`, source: { tool: 'claude' } })
      await appendEvent(deps.reportLogFile, { taskID: `old${i}`, timestamp: iso(local(2026, 9, day, 9, 30)), kind: 'task.archived', project: proj, source: { tool: 'claude' } })
    }
    const cold = await svc.insights('30', undefined, [])
    await svc.insights('30', undefined, [])
    const hot = await svc.insights('30', undefined, [])
    expect(cold.diagnostics.sources.report.sessions).toBe(3)
    expect(hot.diagnostics.sources.report.sessions).toBe(cold.diagnostics.sources.report.sessions)
    const week = await warm(() => svc.week('2026-09-07', []))
    expect(week.diagnostics.sources.report.sessions).toBe(3)
  })
})

describe('range=all', () => {
  it('starts at the earliest day of the report log even when no transcript is that old', async () => {
    const clock = { t: local(2026, 10, 1, 10, 0) }
    const { svc, deps } = make(clock)
    await appendEvent(deps.reportLogFile, { taskID: 'ancient', timestamp: iso(local(2025, 6, 1, 9, 0)), kind: 'task.started', project: proj, taskTitle: 'Old', source: { tool: 'claude' } })
    const all = await svc.insights('all', undefined, [])
    expect(all.from).toBe('2025-06-01')
    expect(all.capped).toBeUndefined()
  })

  it('says so when history reaches the 1830-day cap', async () => {
    const clock = { t: local(2026, 10, 1, 10, 0) }
    const { svc, deps } = make(clock)
    await appendEvent(deps.reportLogFile, { taskID: 'edge', timestamp: iso(local(2021, 10, 5, 9, 0)), kind: 'task.started', project: proj, taskTitle: 'Edge', source: { tool: 'claude' } })
    const all = await svc.insights('all', undefined, [])
    expect(all.capped).toBe(true)
    expect(all.cappedFromDay).toBe('2021-09-27')
    const thirty = await svc.insights('30', undefined, [])
    expect(thirty.capped).toBeUndefined()
  })

  it('says so when the report log has events older than the cap', async () => {
    const clock = { t: local(2026, 10, 1, 10, 0) }
    const { svc, deps } = make(clock)
    await appendEvent(deps.reportLogFile, { taskID: 'older', timestamp: iso(local(2019, 1, 5, 9, 0)), kind: 'task.started', project: proj, taskTitle: 'Older', source: { tool: 'claude' } })
    const all = await svc.insights('all', undefined, [])
    expect(all.capped).toBe(true)
    expect(all.cappedFromDay).toBe('2021-09-27')
  })
})

describe('a requested project that has no detail', () => {
  it('names why: hidden, active only outside the range, or never active', async () => {
    const clock = { t: local(2026, 10, 1, 10, 0) }
    const { svc } = make(clock)
    const hidden = await svc.insights('30', '/fx/proj-a', ['/fx/proj-a'])
    expect(hidden.project).toBeUndefined()
    expect(hidden.missingProject).toEqual({ state: 'hidden', name: 'proj-a' })
    const none = await svc.insights('30', '/never/seen/secret-proj', [])
    expect(none.missingProject).toEqual({ state: 'none', name: 'secret-proj' })
  })
})

describe('hidden keys that matched', () => {
  it('day, week and insights name the hidden keys behind hiddenCount (and not the ones that matched nothing)', async () => {
    const clock = { t: local(2026, 10, 1, 10, 0) }
    const { svc } = make(clock)
    const hidden = ['/fx/proj-a', '/never/seen']
    expect((await svc.day('2026-09-30', hidden)).hiddenKeys).toEqual(['/fx/proj-a'])
    expect((await svc.week('2026-09-28', hidden)).hiddenKeys).toEqual(['/fx/proj-a'])
    expect((await svc.insights('30', undefined, hidden)).hiddenKeys).toEqual(['/fx/proj-a'])
    expect((await svc.day('2026-09-30', [])).hiddenKeys).toEqual([])
  })
})
