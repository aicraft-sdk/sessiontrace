import type { WorklogDeps } from './deps.js'
import type { DayPayload, InsightsPayload, InsightsRange, SessionSourceFilter, StatusPayload, WeekPayload } from './types.js'
import { dayKey, localDayBounds } from './time.js'
import { createSourceCollector, type CollectorOptions } from './service-sources.js'
import { createReportReader } from './service-reports.js'
import { buildCores, dayPayload, diagnosticsOf, nameProjects } from './service-day.js'
import { createHistory } from './service-history.js'
import { createStampObserver } from './service-stamp.js'
import { createRecaps } from './service-recaps.js'

// Orchestrator (Decision 1 split rule: wiring and composition only, <= 250
// lines). All I/O goes through the injected WorklogDeps.

export { DERIVED_LIVE_MS } from './merge.js'

export interface DayOptions {
  /** Show the `cursor (no workspace)` pseudo-project (hidden, and counted in hiddenCount, by default). */
  includeUnattributed?: boolean
  /** Only passive sessions of this tool (the dashboard's provider filter); reported tasks stay. */
  source?: SessionSourceFilter
}

export interface WorklogService {
  /** Local date key (YYYY-MM-DD) of the injected clock; the default for `day`. */
  today(): string
  day(date: string, hidden: string[], opts?: DayOptions): Promise<DayPayload>
  status(): Promise<StatusPayload>
  /** The Monday-based week containing `start` (any date of it); always 7 days. */
  week(start: string, hidden: string[], opts?: DayOptions): Promise<WeekPayload>
  insights(range: InsightsRange, project: string | undefined, hidden: string[], opts?: DayOptions): Promise<InsightsPayload>
  /** Sorted, distinct project keys with activity in the last `sinceDays` local days, from all sources, whatever is hidden. */
  projectKeys(sinceDays: number): Promise<string[]>
  /** Resolves when the background index pass is done (tests and the live harness; never rejects). */
  settled(): Promise<void>
  /** Persists the source index immediately. */
  flush(): void
  /** Ends the background indexing (no pass, retry or save after it returns); the server calls it on shutdown. */
  close(): void
}

export function createWorklogService(deps: WorklogDeps, collectorOptions?: CollectorOptions): WorklogService {
  const sources = createSourceCollector(deps, { ...(deps.inlineBudgetMs !== undefined ? { inlineBudgetMs: deps.inlineBudgetMs } : {}), ...collectorOptions })
  const reports = createReportReader(deps)
  const observe = createStampObserver(sources, deps.now)
  const recaps = createRecaps(deps)
  const history = createHistory({ deps, sources, reports, observe, recaps })

  async function day(date: string, hidden: string[], opts: DayOptions = {}): Promise<DayPayload> {
    const window = localDayBounds(date)
    const now = deps.now()
    // Same freshness rule as the week and insights: never a listing older than the observed change stamp.
    const collected = await sources.collect(window, { minListedAt: observe.last().since })
    // Reported tasks claim passive sessions and replace their text; report events are activity too (BC-5).
    const sessions = opts.source ? collected.sessions.filter((s) => s.source === opts.source) : collected.sessions
    const merged = await reports.mergeDays(sessions, [window], now, collected.reportLogStat)
    const core = nameProjects(buildCores([date], merged))[0]!
    const payload = dayPayload(core, { hidden: new Set(hidden), includeUnattributed: opts.includeUnattributed === true }, { diagnostics: diagnosticsOf(collected, merged), partial: collected.partial, now })
    // Per request, after the payload exists: never part of anything memoized, never waits for a model.
    return recaps.attachDay(payload)
  }

  return {
    today: () => dayKey(deps.now()),
    day,
    week: history.week,
    insights: history.insights,
    projectKeys: history.projectKeys,
    status: async () => {
      const { reportLogStat, ...base } = await sources.status()
      observe.record(base.stamp)
      const report = await reports.status(reportLogStat)
      return {
        ...base,
        sources: { ...base.sources, report: report.diag },
        reportLog: { ...base.reportLog, ...(report.lastEventAt ? { lastEventAt: report.lastEventAt } : {}) },
      }
    },
    settled: () => Promise.all([sources.settled(), recaps.idle()]).then(() => undefined),
    flush: () => sources.flush(),
    close: () => {
      recaps.close()
      sources.close()
    },
  }
}
