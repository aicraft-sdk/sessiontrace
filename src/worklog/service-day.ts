import type { DayPayload, Diagnostics, ProjectDay, ProjectRef, TaskView } from './types.js'
import type { CollectResult } from './service-sources.js'
import type { ReportMergeDays } from './service-reports.js'
import { activeMs, sessionize } from './sessionize.js'
import { disambiguateNames } from './project-root.js'
import { unionMs } from './aggregate.js'
import { localDayBounds } from './time.js'
import { NO_WORKSPACE_KEY } from './sources/cursor.js'

// Per-day composition for the work log service (Decision 1 split rule): turns the
// merged tasks and points of one or many days into project days, and a project
// day set into the `day.json` payload. Pure: no I/O, no clock.

/** One local day of every project that was active in it, hidden or not (the view filter is applied later, per request). */
export interface DayCore {
  date: string
  start: number
  end: number
  projects: ProjectDay[]
}

export interface DayView {
  hidden: ReadonlySet<string>
  /** Show the `cursor (no workspace)` pseudo-project (hidden, and counted separately, by default). */
  includeUnattributed: boolean
}

/**
 * Project days for `dates` (one per date, in order) from the merged tasks of those days, with the projects' resolved
 * names. Cores are cacheable as they are; nameProjects() makes names unique across whatever set a request shows.
 */
export function buildCores(dates: string[], merged: ReportMergeDays): DayCore[] {
  return dates.map((date, i) => {
    const { start, end } = localDayBounds(date)
    const m = merged.days[i]!
    const byProject = new Map<string, { project: ProjectRef; points: number[]; tasks: TaskView[] }>()
    for (const t of m.tasks) {
      let entry = byProject.get(t.project.key)
      if (!entry) {
        entry = { project: t.project, points: m.pointsByProject.get(t.project.key) ?? [], tasks: [] }
        byProject.set(t.project.key, entry)
      }
      entry.tasks.push(t)
    }
    const projects = [...byProject.values()].map((e): ProjectDay => {
      const sessions = sessionize(e.points, e.project.key, start, end)
      const tasks = [...e.tasks].sort((a, b) => b.lastTs - a.lastTs)
      return { project: e.project, activeMs: activeMs(sessions), sessions, tasks, recap: { status: 'none' } }
    })
    return { date, start, end, projects }
  })
}

/** The same cores with project names made unique across all of them (same basename twice becomes `parent/name`). */
export function nameProjects(cores: DayCore[]): DayCore[] {
  const refs = new Map<string, ProjectRef>()
  for (const c of cores) for (const p of c.projects) refs.set(p.project.key, p.project)
  const named = new Map(disambiguateNames([...refs.values()]).map((r) => [r.key, r]))
  const renamed = (r: ProjectRef): ProjectRef => named.get(r.key) ?? r
  if ([...refs.values()].every((r) => renamed(r).name === r.name)) return cores
  return cores.map((c) => ({
    ...c,
    projects: c.projects.map((p) => ({ ...p, project: renamed(p.project), tasks: p.tasks.map((t) => ({ ...t, project: renamed(t.project) })) })),
  }))
}

const shownIn = (view: DayView) => (p: ProjectDay): boolean =>
  !view.hidden.has(p.project.key) && (view.includeUnattributed || p.project.key !== NO_WORKSPACE_KEY)

/** Distinct hidden projects (the unattributed pseudo-project only when shown) and distinct unattributed chats over the cores. */
export function viewCounts(cores: DayCore[], view: DayView): { hiddenCount: number; unattributedCount: number; hiddenKeys: string[] } {
  const hidden = new Set<string>()
  const chats = new Set<string>()
  for (const core of cores) {
    for (const p of core.projects) {
      if (view.hidden.has(p.project.key) && (view.includeUnattributed || p.project.key !== NO_WORKSPACE_KEY)) hidden.add(p.project.key)
      if (p.project.key === NO_WORKSPACE_KEY) for (const t of p.tasks) chats.add(t.id)
    }
  }
  return { hiddenCount: hidden.size, unattributedCount: chats.size, hiddenKeys: [...hidden].sort() }
}

export function diagnosticsOf(collected: CollectResult, merged: ReportMergeDays): Diagnostics {
  return {
    sources: { ...collected.sources, report: merged.diag },
    excludedProjects: new Set([...collected.excludedKeys, ...merged.excludedKeys]).size,
    logProblems: merged.logProblems,
    indexing: collected.indexing,
    ...(collected.general.length > 0 ? { general: collected.general } : {}),
  }
}

/** The `day.json` payload of one core under a view. Totals and the wall-clock union only cover what is shown. */
export function dayPayload(core: DayCore, view: DayView, meta: { diagnostics: Diagnostics; partial: boolean; now: number }): DayPayload {
  const projects = core.projects
    .filter(shownIn(view))
    .sort((a, b) => b.activeMs - a.activeMs || a.project.name.localeCompare(b.project.name))
  const counts = viewCounts([core], view)
  return {
    date: core.date,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    dayStart: core.start,
    dayEnd: core.end,
    activeMs: projects.reduce((a, p) => a + p.activeMs, 0),
    wallActiveMs: unionMs(projects.flatMap((p) => p.sessions)),
    projects,
    // The unattributed pseudo-project is hidden by default but reported through unattributedCount, not as a hidden project.
    hiddenCount: counts.hiddenCount,
    unattributedCount: counts.unattributedCount,
    hiddenKeys: counts.hiddenKeys,
    diagnostics: meta.diagnostics,
    partial: meta.partial,
    generatedAt: new Date(meta.now).toISOString(),
  }
}
