import type { DayPayload, InsightsPayload, InsightsRange, ProjectRef, ProjectShare, RangeMeta, TaskView, WeekPayload } from './types.js'
import { addDays, localDayBounds } from './time.js'

// Pure aggregation helpers for the work log (SPEC-0028). Week and Insights are
// built from per-day results; the browser only renders what is computed here.

export interface Interval { start: number; end: number }

/**
 * Total length of the union of the intervals (ms). Overlaps count once, which
 * is what "wall-clock active" means across projects that ran at the same time.
 * Empty and inverted intervals contribute nothing; the input is not modified.
 */
export function unionMs(intervals: Interval[]): number {
  const sorted = intervals.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start)
  let total = 0
  let curStart = 0
  let curEnd = -Infinity
  for (const i of sorted) {
    if (i.start > curEnd) {
      if (curEnd > -Infinity) total += curEnd - curStart
      curStart = i.start
      curEnd = i.end
    } else if (i.end > curEnd) {
      curEnd = i.end
    }
  }
  if (curEnd > -Infinity) total += curEnd - curStart
  return total
}

const TASKS_PER_PROJECT = 50

/** The per-project numbers of a set of days: time per project key, largest first, then by name. */
function projectTotals(days: DayPayload[]): Array<{ project: ProjectRef; activeMs: number; activeDays: number }> {
  const by = new Map<string, { project: ProjectRef; activeMs: number; activeDays: number }>()
  for (const d of days) {
    for (const p of d.projects) {
      const e = by.get(p.project.key) ?? { project: p.project, activeMs: 0, activeDays: 0 }
      e.activeMs += p.activeMs
      if (p.activeMs > 0) e.activeDays++
      by.set(p.project.key, e)
    }
  }
  return [...by.values()].sort((a, b) => b.activeMs - a.activeMs || a.project.name.localeCompare(b.project.name))
}

/** Shares of the sum; empty when nothing was active (no division by zero). */
function withShares<T extends { activeMs: number }>(rows: T[]): Array<T & { share: number }> {
  const total = rows.reduce((a, r) => a + r.activeMs, 0)
  return total > 0 ? rows.map((r) => ({ ...r, share: r.activeMs / total })) : []
}

/** One entry per task id: the earliest start, the latest end and the newest day's other fields. */
function dedupeTasks(tasks: TaskView[]): TaskView[] {
  const by = new Map<string, TaskView>()
  for (const t of tasks) {
    const prev = by.get(t.id)
    if (!prev) {
      by.set(t.id, t)
    } else {
      const newer = t.lastTs >= prev.lastTs ? t : prev
      by.set(t.id, { ...newer, firstTs: Math.min(prev.firstTs, t.firstTs), lastTs: Math.max(prev.lastTs, t.lastTs) })
    }
  }
  return [...by.values()]
}

const sumOf = (days: DayPayload[], f: (d: DayPayload) => number): number => days.reduce((a, d) => a + f(d), 0)

/** `days` are the per-day results of the week (any order, missing days allowed); the payload always has the 7 days from `start` (a Monday). */
export function buildWeek(days: DayPayload[], start: string, meta: RangeMeta): WeekPayload {
  const byDate = new Map(days.map((d) => [d.date, d]))
  const dates = Array.from({ length: 7 }, (_, i) => addDays(start, i))
  const week = dates.flatMap((date) => { const d = byDate.get(date); return d ? [d] : [] })
  const shipped = dedupeTasks(week.flatMap((d) => d.projects.flatMap((p) => p.tasks))).filter((t) => t.status === 'Done')
    .sort((a, b) => Number(b.kind === 'reported') - Number(a.kind === 'reported') || b.lastTs - a.lastTs)
  return {
    ...meta,
    start,
    end: dates[6]!,
    timeZone: week[0]?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    activeMs: sumOf(week, (d) => d.activeMs),
    wallActiveMs: sumOf(week, (d) => d.wallActiveMs),
    days: dates.map((date) => {
      const d = byDate.get(date)
      const bounds = localDayBounds(date)
      return {
        date,
        dayStart: d?.dayStart ?? bounds.start,
        dayEnd: d?.dayEnd ?? bounds.end,
        activeMs: d?.activeMs ?? 0,
        wallActiveMs: d?.wallActiveMs ?? 0,
        sessions: (d?.projects ?? []).flatMap((p) => p.sessions.map((s) => ({ projectKey: p.project.key, start: s.start, end: s.end }))),
      }
    }),
    totals: withShares(projectTotals(week)).map(({ project, activeMs, share }): ProjectShare => ({ project, activeMs, share })),
    shipped,
  }
}

/**
 * `daysInRange` and `heatmapDays` are per-day results, oldest first (the heatmap is always the 182 days ending today).
 * The project detail is present only when `projectKey` was active in the range.
 */
export function buildInsights(daysInRange: DayPayload[], heatmapDays: DayPayload[], range: InsightsRange, projectKey: string | undefined, meta: RangeMeta): InsightsPayload {
  const totals = projectTotals(daysInRange)
  const out: InsightsPayload = {
    ...meta,
    range,
    from: daysInRange[0]?.date ?? '',
    to: daysInRange[daysInRange.length - 1]?.date ?? '',
    timeZone: daysInRange[0]?.timeZone ?? heatmapDays[0]?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    totalActiveMs: sumOf(daysInRange, (d) => d.activeMs),
    wallActiveMs: sumOf(daysInRange, (d) => d.wallActiveMs),
    byProject: withShares(totals),
    heatmap: heatmapDays.map((d) => ({ date: d.date, activeMs: d.activeMs, wallActiveMs: d.wallActiveMs })),
  }
  const mine = totals.find((t) => t.project.key === projectKey)
  if (mine) {
    const tasks = dedupeTasks(daysInRange.flatMap((d) => d.projects.filter((p) => p.project.key === projectKey).flatMap((p) => p.tasks)))
      .sort((a, b) => b.lastTs - a.lastTs).slice(0, TASKS_PER_PROJECT)
    out.project = {
      project: mine.project,
      activeMs: mine.activeMs,
      activeDays: mine.activeDays,
      daily: daysInRange.map((d) => ({ date: d.date, activeMs: d.projects.find((p) => p.project.key === projectKey)?.activeMs ?? 0 })),
      tasks,
    }
  }
  return out
}
