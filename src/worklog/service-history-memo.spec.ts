import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { createHistory } from './service-history.js'
import { createSourceCollector } from './service-sources.js'
import { createReportReader, type ReportReader } from './service-reports.js'
import { appendEvent } from './store.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// Past days that can no longer change are memoized per change stamp (plan Task
// 5.1): a repeat request only recomputes the recent days, and any change of the
// sources (here: a new report event) drops the memo.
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

function setup() {
  const deps = fixtureDeps()
  const sources = createSourceCollector(deps, { background: false })
  const real = createReportReader(deps)
  const windows: number[] = []
  const reports: ReportReader = { ...real, mergeDays: (s, days, now, stat) => { windows.push(days.length); return real.mergeDays(s, days, now, stat) } }
  return { deps, sources, history: createHistory({ deps, sources, reports }), windows }
}

describe('past-day memo', () => {
  it('a repeat request recomputes only the days that can still change (yesterday and today)', async () => {
    const { history, windows, sources } = setup()
    // The first collect changes the stamp once (the Cursor-not-found state settles), so the memo is first usable on the third request.
    await history.insights('30', undefined, [])
    const second = await history.insights('30', undefined, [])
    const third = await history.insights('30', undefined, [])
    expect(windows).toEqual([182, 182, 2]) // fixture clock 2026-10-01 10:00: 09-30 and 10-01 are not final yet
    expect(third.heatmap).toEqual(second.heatmap)
    expect(third.byProject).toEqual(second.byProject)
    expect(third.totalActiveMs).toBe(70 * 60_000)
    sources.close()
  })

  it('a change of the sources drops the memo', async () => {
    const { history, windows, sources, deps } = setup()
    await history.insights('30', undefined, [])
    await history.insights('30', undefined, [])
    await history.insights('30', undefined, [])
    await appendEvent(deps.reportLogFile, {
      taskID: 't1', timestamp: new Date(2026, 8, 20, 9, 0).toISOString(), kind: 'task.started', project: { name: 'p', path: '/fx/proj-a' }, taskTitle: 'r', source: { tool: 'claude' },
    })
    const after = await history.insights('30', undefined, [])
    expect(windows).toEqual([182, 182, 2, 182])
    const sep20 = after.heatmap.find((h) => h.date === '2026-09-20')
    expect(sep20?.activeMs).toBe(5 * 60_000)
    sources.close()
  })

  it('a partial (budget-limited) result is never memoized', async () => {
    const deps = fixtureDeps()
    const sources = createSourceCollector(deps, { background: false, inlineBudgetMs: 0 })
    const real = createReportReader(deps)
    const windows: number[] = []
    const reports: ReportReader = { ...real, mergeDays: (s, days, now, stat) => { windows.push(days.length); return real.mergeDays(s, days, now, stat) } }
    const history = createHistory({ deps, sources, reports })
    expect((await history.insights('30', undefined, [])).partial).toBe(true)
    await history.insights('30', undefined, [])
    expect(windows[1]).toBe(182)
    await sources.settled()
    sources.close()
  })
})
