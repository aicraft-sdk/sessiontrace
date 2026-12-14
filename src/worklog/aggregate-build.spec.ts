import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { buildInsights, buildWeek } from './aggregate.js'
import { addDays, localDayBounds } from './time.js'
import type { DayPayload, ProjectDay, ProjectRef, RangeMeta, TaskView } from './types.js'

const MIN = 60_000
let prevTz: string | undefined
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
})

const A: ProjectRef = { key: '/fx/a', name: 'a', path: '/fx/a' }
const B: ProjectRef = { key: '/fx/b', name: 'b', path: '/fx/b' }
const meta: RangeMeta = {
  diagnostics: { sources: { claude: { found: true }, cursor: { found: true }, report: { found: false } }, excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 } },
  partial: false, hiddenCount: 0, unattributedCount: 0, generatedAt: 'now',
}

function task(id: string, project: ProjectRef, over: Partial<TaskView> = {}): TaskView {
  return { id, kind: 'derived', title: id, titleKind: 'ai-title', status: 'Done', project, sources: ['claude'], firstTs: 1, lastTs: 2, ...over }
}

/** A project's single session of `minutes` starting at `hour` on `date`. */
function proj(date: string, project: ProjectRef, hour: number, minutes: number, tasks: TaskView[] = []): ProjectDay {
  const start = localDayBounds(date).start + hour * 60 * MIN
  return { project, activeMs: minutes * MIN, sessions: [{ projectKey: project.key, start, end: start + minutes * MIN, points: 2 }], tasks, recap: { status: 'none' } }
}

function day(date: string, projects: ProjectDay[], wall?: number): DayPayload {
  const { start, end } = localDayBounds(date)
  const sum = projects.reduce((a, p) => a + p.activeMs, 0)
  return { date, timeZone: 'Europe/Madrid', dayStart: start, dayEnd: end, activeMs: sum, wallActiveMs: wall ?? sum, projects, hiddenCount: 0, unattributedCount: 0, diagnostics: meta.diagnostics, partial: false, generatedAt: 'now' }
}

describe('buildWeek', () => {
  it('always has exactly 7 days, Monday to Sunday, with empty days filled in', () => {
    const w = buildWeek([day('2026-09-30', [proj('2026-09-30', A, 9, 60)])], '2026-09-28', meta)
    expect(w.start).toBe('2026-09-28')
    expect(w.end).toBe('2026-10-04')
    expect(w.days.map((d) => d.date)).toEqual(['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'])
    expect(w.days.map((d) => d.activeMs)).toEqual([0, 0, 60 * MIN, 0, 0, 0, 0])
    expect(w.days[2]!.sessions).toEqual([{ projectKey: '/fx/a', start: localDayBounds('2026-09-30').start + 9 * 60 * MIN, end: localDayBounds('2026-09-30').start + 10 * 60 * MIN }])
    expect(w.timeZone).toBe('Europe/Madrid')
    // Every day carries its own local bounds (a DST day is 23 h or 25 h), also when the day had no payload.
    expect(w.days.map((d) => (d.dayEnd - d.dayStart) / (60 * MIN))).toEqual([24, 24, 24, 24, 24, 24, 24])
    expect(w.days[2]).toMatchObject({ dayStart: localDayBounds('2026-09-30').start, dayEnd: localDayBounds('2026-09-30').end })
    expect(w.diagnostics).toBe(meta.diagnostics)
    expect(w.partial).toBe(false)
  })

  it('the fall-back Sunday of 2026-10-25 is a 25 h track and the spring-forward one (2026-03-29) 23 h', () => {
    const fall = buildWeek([], '2026-10-19', meta)
    expect(fall.days.map((d) => (d.dayEnd - d.dayStart) / (60 * MIN))).toEqual([24, 24, 24, 24, 24, 24, 25])
    const spring = buildWeek([], '2026-03-23', meta)
    expect(spring.days.map((d) => (d.dayEnd - d.dayStart) / (60 * MIN))).toEqual([24, 24, 24, 24, 24, 24, 23])
  })

  it('carries the per-project sum and the wall-clock union per day and for the week', () => {
    const w = buildWeek([
      day('2026-09-28', [proj('2026-09-28', A, 9, 60), proj('2026-09-28', B, 9, 30)], 60 * MIN),
      day('2026-09-29', [proj('2026-09-29', A, 9, 20)]),
    ], '2026-09-28', meta)
    expect(w.days[0]).toMatchObject({ activeMs: 90 * MIN, wallActiveMs: 60 * MIN })
    expect(w.activeMs).toBe(110 * MIN)
    expect(w.wallActiveMs).toBe(80 * MIN)
  })

  it('totals are per project, largest first, and shares sum to 1', () => {
    const w = buildWeek([
      day('2026-09-28', [proj('2026-09-28', A, 9, 30), proj('2026-09-28', B, 12, 10)]),
      day('2026-09-29', [proj('2026-09-29', B, 9, 40), proj('2026-09-29', A, 12, 5)]),
    ], '2026-09-28', meta)
    expect(w.totals.map((t) => [t.project.key, t.activeMs / MIN])).toEqual([['/fx/b', 50], ['/fx/a', 35]])
    expect(w.totals.reduce((a, t) => a + t.share, 0)).toBeCloseTo(1, 9)
    expect(w.totals[0]!.share).toBeCloseTo(50 / 85, 9)
  })

  it('a week with no activity has empty totals and no NaN anywhere', () => {
    const w = buildWeek([], '2026-09-28', meta)
    expect(w.totals).toEqual([])
    expect(w.shipped).toEqual([])
    expect(w.activeMs).toBe(0)
    expect(JSON.stringify(w)).not.toMatch(/null|NaN/)
  })

  it('shipped lists Done tasks only, deduped across days, reported first then newest first', () => {
    const w = buildWeek([
      day('2026-09-28', [proj('2026-09-28', A, 9, 30, [
        task('claude:old', A, { lastTs: 10 }), task('claude:live', A, { status: 'Doing', lastTs: 99 }), task('claude:span', A, { firstTs: 5, lastTs: 20 }),
      ])]),
      day('2026-09-29', [proj('2026-09-29', A, 9, 30, [
        task('claude:span', A, { firstTs: 30, lastTs: 40 }), task('report:r1', A, { kind: 'reported', lastTs: 1 }), task('claude:new', A, { lastTs: 50 }),
      ])]),
    ], '2026-09-28', meta)
    expect(w.shipped.map((t) => t.id)).toEqual(['report:r1', 'claude:new', 'claude:span', 'claude:old'])
    expect(w.shipped.find((t) => t.id === 'claude:span')).toMatchObject({ firstTs: 5, lastTs: 40 })
  })
})

describe('buildInsights', () => {
  const today = '2026-10-01'
  const heat = (fill: (d: string) => ProjectDay[]): DayPayload[] =>
    Array.from({ length: 182 }, (_, i) => addDays(today, i - 181)).map((d) => day(d, fill(d)))

  it('heatmap has exactly the 182 given days, oldest first, with both numbers', () => {
    const days = heat((d) => (d === today ? [proj(d, A, 9, 30), proj(d, B, 9, 30)] : []))
    days[181] = day(today, [proj(today, A, 9, 30), proj(today, B, 9, 30)], 30 * MIN)
    const ins = buildInsights(days.slice(-7), days, '7', undefined, meta)
    expect(ins.heatmap).toHaveLength(182)
    expect(ins.heatmap[0]!.date).toBe(addDays(today, -181))
    expect(ins.heatmap[181]).toEqual({ date: today, activeMs: 60 * MIN, wallActiveMs: 30 * MIN })
    expect(ins.from).toBe(addDays(today, -6))
    expect(ins.to).toBe(today)
    expect(ins.range).toBe('7')
  })

  it('byProject: shares sum to 1, activeDays counts days with time, largest first then by name', () => {
    const days = heat((d) => (d === today ? [proj(d, A, 9, 30)] : d === addDays(today, -1) ? [proj(d, A, 9, 30), proj(d, B, 9, 60)] : []))
    const ins = buildInsights(days.slice(-30), days, '30', undefined, meta)
    expect(ins.totalActiveMs).toBe(120 * MIN)
    expect(ins.byProject.map((p) => [p.project.key, p.activeMs / MIN, p.activeDays])).toEqual([['/fx/a', 60, 2], ['/fx/b', 60, 1]])
    expect(ins.byProject.reduce((a, p) => a + p.share, 0)).toBeCloseTo(1, 9)
  })

  it('zero total gives an empty byProject and no NaN', () => {
    const days = heat(() => [])
    const ins = buildInsights(days.slice(-30), days, '30', undefined, meta)
    expect(ins.byProject).toEqual([])
    expect(ins.totalActiveMs).toBe(0)
    expect(JSON.stringify(ins)).not.toMatch(/NaN|null/)
  })

  it('project detail covers the range days only and keeps the latest 50 tasks, newest first', () => {
    const many = Array.from({ length: 60 }, (_, i) => task(`claude:t${i}`, A, { lastTs: 1000 + i }))
    const days = heat((d) => (d === today ? [proj(d, A, 9, 30, many), proj(d, B, 9, 5, [task('claude:b', B)])] : d === addDays(today, -2) ? [proj(d, A, 9, 15)] : []))
    const ins = buildInsights(days.slice(-7), days, '7', '/fx/a', meta)
    expect(ins.project?.project.key).toBe('/fx/a')
    expect(ins.project?.activeMs).toBe(45 * MIN)
    expect(ins.project?.activeDays).toBe(2)
    expect(ins.project?.daily).toHaveLength(7)
    expect(ins.project?.daily.map((d) => d.activeMs / MIN)).toEqual([0, 0, 0, 0, 15, 0, 30])
    expect(ins.project?.tasks).toHaveLength(50)
    expect(ins.project?.tasks[0]!.id).toBe('claude:t59')
    expect(ins.project?.tasks.some((t) => t.id === 'claude:b')).toBe(false)
  })

  it('an unknown project key has no detail', () => {
    const days = heat(() => [])
    expect(buildInsights(days.slice(-7), days, '7', '/fx/nope', meta).project).toBeUndefined()
  })
})
