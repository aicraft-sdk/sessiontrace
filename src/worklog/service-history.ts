import type { WorklogDeps } from './deps.js'
import type { DayPayload, Diagnostics, InsightsPayload, InsightsRange, SessionSourceFilter, WeekPayload } from './types.js'
import type { SourceCollector } from './service-sources.js'
import type { ReportReader } from './service-reports.js'
import { buildCores, dayPayload, diagnosticsOf, nameProjects, viewCounts, type DayCore, type DayView } from './service-day.js'
import { buildInsights, buildWeek } from './aggregate.js'
import { REPORTED_OPEN_MS } from './merge.js'
import { addDays, dayKey, localDayBounds, weekStart } from './time.js'
import { NO_WORKSPACE_KEY } from './sources/cursor.js'
import { createStampObserver, type StampObserver } from './service-stamp.js'
import type { Recaps } from './service-recaps.js'

// Week, Insights and project-key listing (Decision 1 split rule: composition
// only). Every multi-day request reads the sources ONCE for its whole window and
// derives the per-day results from that, so a week or 6 months never costs one
// source read per day. Days that can no longer change are memoized per stamp.

/** The heatmap always shows 26 weeks. */
export const HEATMAP_DAYS = 182
/** `range=all` never looks further back than this (about five years); older activity is ignored. */
export const MAX_ALL_DAYS = 1830
/** Activity this close to the start of the `range=all` window counts as "history continues past the cap" (sparse use leaves gaps). */
const CAP_EDGE_DAYS = 30

export interface HistoryHost {
  deps: WorklogDeps
  sources: SourceCollector
  reports: ReportReader
  /** Shared with the day view so both read the sources under the same freshness rule; created here when absent. */
  observe?: StampObserver
  /** Peeks cached recaps for the week's day payloads (never queues a run; Insights never attaches). Absent: every recap stays `none`. */
  recaps?: Recaps
}

export interface ViewOptions { includeUnattributed?: boolean; source?: SessionSourceFilter }

export interface History {
  week(start: string, hidden: string[], opts?: ViewOptions): Promise<WeekPayload>
  insights(range: InsightsRange, project: string | undefined, hidden: string[], opts?: ViewOptions): Promise<InsightsPayload>
  /** Sorted, distinct project keys with activity in the last `sinceDays` local days (today included), whatever is hidden. */
  projectKeys(sinceDays: number): Promise<string[]>
}

interface Loaded {
  cores: DayCore[]
  diagnostics: Diagnostics
  partial: boolean
  now: number
  /** Local date of the earliest indexed point or report event inside the window, or null when there is none. */
  earliest: string | null
  /** The report log has events before the window starts (history continues past it). */
  reportsBefore: boolean
}

function datesBetween(first: string, last: string): string[] {
  const out: string[] = []
  for (let d = first; d <= last; d = addDays(d, 1)) out.push(d)
  return out
}

/** Distinct reported task ids over the cores: the report source's session count, whichever days were recomputed. */
function reportedTaskCount(cores: DayCore[]): number {
  const ids = new Set<string>()
  for (const c of cores) for (const p of c.projects) for (const t of p.tasks) if (t.kind === 'reported') ids.add(t.id)
  return ids.size
}

/** A day can be served from the memo only when nothing in it can change without the sources changing. */
function stable(core: DayCore, now: number): boolean {
  // A reported task's status derives from its global last event (it can span days): while it is Doing it flips to Done with time alone.
  if (core.end + REPORTED_OPEN_MS > now) return false
  return !core.projects.some((p) => p.tasks.some((t) => t.kind === 'reported' && t.status === 'Doing'))
}

/** Display name for a project key that has no detail: the resolved name when it was seen, else the last path segment (never the whole key). */
function missingProject(cores: DayCore[], key: string, hidden: ReadonlySet<string>, rangeFrom: string): NonNullable<InsightsPayload['missingProject']> {
  let name: string | null = null
  let inRange = false
  for (const c of cores) {
    const p = c.projects.find((x) => x.project.key === key)
    if (!p) continue
    name = p.project.name
    if (c.date >= rangeFrom) inRange = true
  }
  const shown = name ?? (key.split(/[\\/]/).filter(Boolean).pop() ?? 'project')
  if (name === null) return { state: 'none', name: shown }
  if (hidden.has(key)) return { state: 'hidden', name: shown }
  return { state: inRange ? 'none' : 'outside-range', name: shown }
}

interface Memo { stamp: string; map: Map<string, DayCore> }

export function createHistory(host: HistoryHost): History {
  const { deps, sources, reports } = host
  const observe = host.observe ?? createStampObserver(sources, deps.now)
  // Complete, no-longer-changing days (cores before naming). One snapshot per change stamp: a request writes only into the
  // snapshot it read, so a slow request that started under an older stamp can never leak its data into a newer one.
  let memo: Memo = { stamp: '', map: new Map() }

  /**
   * Cores for first..last. `floor` (range=all): start at the earliest indexed day instead, but never later than `floor`
   * and never before `first`.
   */
  async function load(first: string, last: string, floor?: string, source?: SessionSourceFilter): Promise<Loaded> {
    const now = deps.now()
    const observed = await observe.observe()
    if (observed.stamp !== memo.stamp) memo = { stamp: observed.stamp, map: new Map() }
    const snapshot = memo
    const window = { start: localDayBounds(first).start, end: localDayBounds(last).end }
    const listed = await sources.collect(window, { minListedAt: observed.since })
    // Provider filter: only that tool's passive sessions; memo entries are kept per filter (key 'source|date').
    const collected = source ? { ...listed, sessions: listed.sessions.filter((s) => s.source === source) } : listed
    const memoKey = (d: string): string => (source ?? 'all') + '|' + d
    let earliestPoint = Infinity
    for (const s of collected.sessions) for (const p of s.points) if (p >= window.start && p < window.end && p < earliestPoint) earliestPoint = p
    const logFirst = await reports.earliestEvent(window, collected.reportLogStat)
    if (logFirst !== null && logFirst < earliestPoint) earliestPoint = logFirst
    const reportsBefore = (await reports.earliestEvent({ start: Number.NEGATIVE_INFINITY, end: window.start }, collected.reportLogStat)) !== null
    const earliest = earliestPoint === Infinity ? null : dayKey(earliestPoint)
    let from = first
    if (floor !== undefined) from = earliest !== null && earliest < floor ? (earliest > first ? earliest : first) : floor
    const dates = datesBetween(from, last)
    const missing = dates.filter((d) => !snapshot.map.has(memoKey(d)))
    const merged = await reports.mergeDays(collected.sessions, missing.map(localDayBounds), now, collected.reportLogStat)
    const fresh = new Map(buildCores(missing, merged).map((c) => [c.date, c]))
    // Only into the snapshot read above, and only while it is still the live one (a newer stamp replaced it otherwise),
    // and only from a listing that cannot predate the stamp (a cached one could show the state from before the change).
    const listedAfterStamp = collected.listedAt === undefined || collected.listedAt >= observed.since
    if (!collected.partial && listedAfterStamp && memo === snapshot) for (const [date, core] of fresh) if (stable(core, now)) snapshot.map.set(memoKey(date), core)
    const raw = dates.map((d) => fresh.get(d) ?? snapshot.map.get(memoKey(d))!)
    const diagnostics = diagnosticsOf(collected, merged)
    const report = diagnostics.sources.report
    // Counted over the whole window, not over the days this request happened to recompute (cold and warm must agree).
    if (report.found) diagnostics.sources.report = { ...report, sessions: reportedTaskCount(raw) }
    return { cores: nameProjects(raw), diagnostics, partial: collected.partial, now, earliest, reportsBefore }
  }

  const viewOf = (hidden: string[], opts: ViewOptions): DayView => ({ hidden: new Set(hidden), includeUnattributed: opts.includeUnattributed === true })
  const payloads = (l: Loaded, view: DayView): DayPayload[] => l.cores.map((c) => dayPayload(c, view, { diagnostics: l.diagnostics, partial: l.partial, now: l.now }))
  const metaOf = (l: Loaded, view: DayView) => ({
    diagnostics: l.diagnostics, partial: l.partial, ...viewCounts(l.cores, view), generatedAt: new Date(l.now).toISOString(),
  })

  async function week(start: string, hidden: string[], opts: ViewOptions = {}): Promise<WeekPayload> {
    const monday = weekStart(start)
    const l = await load(monday, addDays(monday, 6), undefined, opts.source)
    const view = viewOf(hidden, opts)
    const days = payloads(l, view).map((d) => host.recaps?.peekDay(d) ?? d)
    const built = buildWeek(days, monday, metaOf(l, view))
    const recaps = host.recaps
    if (!recaps) return built
    const byDate = new Map(days.map((d) => [d.date, d]))
    return { ...built, days: built.days.map((row) => ({ ...row, recap: recaps.weekRow(byDate.get(row.date)?.projects ?? []) })) }
  }

  async function insights(range: InsightsRange, project: string | undefined, hidden: string[], opts: ViewOptions = {}): Promise<InsightsPayload> {
    const today = dayKey(deps.now())
    const heatStart = addDays(today, -(HEATMAP_DAYS - 1))
    const view = viewOf(hidden, opts)
    let l: Loaded
    let rangeFrom: string
    let capFrom: string | null = null
    if (range === 'all') {
      capFrom = addDays(today, -MAX_ALL_DAYS)
      l = await load(capFrom, today, heatStart, opts.source)
      rangeFrom = l.earliest ?? today
    } else {
      rangeFrom = range === 'month' ? today.slice(0, 8) + '01' : addDays(today, -(Number(range) - 1))
      l = await load(rangeFrom < heatStart ? rangeFrom : heatStart, today, undefined, opts.source)
    }
    const all = payloads(l, view)
    const out = buildInsights(all.filter((d) => d.date >= rangeFrom), all.filter((d) => d.date >= heatStart), range, project, metaOf(l, view))
    if (capFrom !== null && (l.reportsBefore || (l.earliest !== null && l.earliest <= addDays(capFrom, CAP_EDGE_DAYS)))) {
      out.capped = true
      out.cappedFromDay = capFrom
    }
    if (project !== undefined && !out.project) out.missingProject = missingProject(l.cores, project, new Set(hidden), rangeFrom)
    return out
  }

  async function projectKeys(sinceDays: number): Promise<string[]> {
    const today = dayKey(deps.now())
    const l = await load(addDays(today, -Math.max(0, Math.floor(sinceDays))), today)
    const keys = new Set<string>()
    for (const c of l.cores) for (const p of c.projects) if (p.project.key !== NO_WORKSPACE_KEY) keys.add(p.project.key)
    return [...keys].sort()
  }

  return { week, insights, projectKeys }
}
