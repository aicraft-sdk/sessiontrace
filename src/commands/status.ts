import type { Command } from 'commander'
import { loadPricing } from '../models.js'
import { parseAllSessions, filterProjectsByName } from '../parser.js'
import { renderStatusBar } from '../format.js'
import type { DateRange, ProjectSummary } from '../types.js'
import { type PeriodData, type ProviderCost, buildMenubarPayload } from '../menubar-json.js'
import { addNewDays, getDaysInRange, loadDailyCache, saveDailyCache, withDailyCacheLock } from '../daily-cache.js'
import { aggregateProjectsIntoDays, buildPeriodDataFromDays } from '../day-aggregator.js'
import { scanAndDetect } from '../optimize.js'
import { getAllProviders } from '../providers/index.js'
import { getCurrency } from '../currency.js'
import { getPlanUsageOrNull } from '../plan-usage.js'
import {
  BACKFILL_DAYS,
  MS_PER_DAY,
  buildPeriodData,
  collect,
  getDateRange,
  toDateString,
  toJsonPlanSummary,
  type JsonPlanSummary,
} from './_shared.js'

export function register(program: Command): void {
  program
    .command('status')
    .description('Compact status output (today + week + month)')
    .option('--format <format>', 'Output format: terminal, menubar-json, json', 'terminal')
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
    .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
    .option('--period <period>', 'Primary period for menubar-json: today, week, 30days, month, all', 'today')
    .option('--no-optimize', 'Skip optimize findings (menubar-json only, faster)')
    .action(async (opts) => {
      await loadPricing()
      const pf = opts.provider
      const fp = (p: ProjectSummary[]) => filterProjectsByName(p, opts.project, opts.exclude)
      if (opts.format === 'menubar-json') {
        const periodInfo = getDateRange(opts.period)
        const now = new Date()
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        const yesterdayEnd = new Date(todayStart.getTime() - 1)
        const yesterdayStr = toDateString(new Date(todayStart.getTime() - MS_PER_DAY))
        const isAllProviders = pf === 'all'

        // The daily cache is provider-agnostic: always backfill it from .all so subsequent
        // provider-filtered reads can derive per-provider cost+calls from DailyEntry.providers.
        // Yesterday is always recomputed: it may have been cached mid-day with partial data.
        const cache = await withDailyCacheLock(async () => {
          let c = await loadDailyCache()

          // Evict yesterday (and any stale future entries) so the gap fill recomputes them.
          const hadYesterday = c.days.some(d => d.date >= yesterdayStr)
          if (hadYesterday) {
            const freshDays = c.days.filter(d => d.date < yesterdayStr)
            const latestFresh = freshDays.length > 0 ? freshDays[freshDays.length - 1].date : null
            c = { ...c, days: freshDays, lastComputedDate: latestFresh }
          }

          const gapStart = c.lastComputedDate
            ? new Date(
                parseInt(c.lastComputedDate.slice(0, 4)),
                parseInt(c.lastComputedDate.slice(5, 7)) - 1,
                parseInt(c.lastComputedDate.slice(8, 10)) + 1
              )
            : new Date(todayStart.getTime() - BACKFILL_DAYS * MS_PER_DAY)

          if (gapStart.getTime() <= yesterdayEnd.getTime()) {
            const gapRange: DateRange = { start: gapStart, end: yesterdayEnd }
            const gapProjects = filterProjectsByName(await parseAllSessions(gapRange, 'all'), opts.project, opts.exclude)
            const gapDays = aggregateProjectsIntoDays(gapProjects)
            c = addNewDays(c, gapDays, yesterdayStr)
            await saveDailyCache(c)
          }
          return c
        })

        // CURRENT PERIOD DATA
        // - .all provider: assemble from cache + today (fast)
        // - specific provider: parse the period range with provider filter (correct, but slower)
        let currentData: PeriodData
        let scanProjects: ProjectSummary[]
        let scanRange: DateRange

        if (isAllProviders) {
          // Parse only today's sessions; historical data comes from cache to avoid double-counting
          const todayRange: DateRange = { start: todayStart, end: new Date() }
          const todayProjects = fp(await parseAllSessions(todayRange, 'all'))
          const todayDays = aggregateProjectsIntoDays(todayProjects)
          const rangeStartStr = toDateString(periodInfo.range.start)
          const rangeEndStr = toDateString(periodInfo.range.end)
          const historicalDays = getDaysInRange(cache, rangeStartStr, yesterdayStr)
          const todayInRange = todayDays.filter(d => d.date >= rangeStartStr && d.date <= rangeEndStr)
          const allDays = [...historicalDays, ...todayInRange].sort((a, b) => a.date.localeCompare(b.date))
          currentData = buildPeriodDataFromDays(allDays, periodInfo.label)
          scanProjects = todayProjects
          scanRange = periodInfo.range
        } else {
          const projects = fp(await parseAllSessions(periodInfo.range, pf))
          currentData = buildPeriodData(periodInfo.label, projects)
          scanProjects = projects
          scanRange = periodInfo.range
        }

        // PROVIDERS
        // For .all: enumerate every provider with cost across the period (from cache) + installed-but-zero.
        // For specific: just this single provider with its scoped cost.
        const allProviders = await getAllProviders()
        const displayNameByName = new Map(allProviders.map(p => [p.name, p.displayName]))
        const providers: ProviderCost[] = []
        if (isAllProviders) {
          // Parse only today; historical provider costs come from cache
          const todayRangeForProviders: DateRange = { start: todayStart, end: new Date() }
          const todayDaysForProviders = aggregateProjectsIntoDays(fp(await parseAllSessions(todayRangeForProviders, 'all')))
          const rangeStartStr = toDateString(periodInfo.range.start)
          const todayStr = toDateString(todayStart)
          const allDaysForProviders = [
            ...getDaysInRange(cache, rangeStartStr, yesterdayStr),
            ...todayDaysForProviders.filter(d => d.date === todayStr),
          ]
          const providerTotals: Record<string, number> = {}
          for (const d of allDaysForProviders) {
            for (const [name, p] of Object.entries(d.providers)) {
              providerTotals[name] = (providerTotals[name] ?? 0) + p.cost
            }
          }
          for (const [name, cost] of Object.entries(providerTotals)) {
            providers.push({ name: displayNameByName.get(name) ?? name, cost })
          }
          for (const p of allProviders) {
            if (providers.some(pc => pc.name === p.displayName)) continue
            const sources = await p.discoverSessions()
            if (sources.length > 0) providers.push({ name: p.displayName, cost: 0 })
          }
        } else {
          const display = displayNameByName.get(pf) ?? pf
          providers.push({ name: display, cost: currentData.cost })
        }

        // DAILY HISTORY (last 365 days)
        // Cache stores per-provider cost+calls per day in DailyEntry.providers, so we can derive
        // a provider-filtered history without re-parsing. Tokens aren't broken down per provider
        // in the cache, so the filtered view shows zero tokens (heatmap/trend still works on cost).
        const historyStartStr = toDateString(new Date(todayStart.getTime() - BACKFILL_DAYS * MS_PER_DAY))
        const allCacheDays = getDaysInRange(cache, historyStartStr, yesterdayStr)
        // Parse only today for history; historical days come from cache
        const todayRangeForHistory: DateRange = { start: todayStart, end: new Date() }
        const allTodayDaysForHistory = aggregateProjectsIntoDays(fp(await parseAllSessions(todayRangeForHistory, 'all')))
        const todayStrForHistory = toDateString(todayStart)
        const fullHistory = [...allCacheDays, ...allTodayDaysForHistory.filter(d => d.date === todayStrForHistory)]
        const dailyHistory = fullHistory.map(d => {
          if (isAllProviders) {
            const topModels = Object.entries(d.models)
              .filter(([name]) => name !== '<synthetic>')
              .sort(([, a], [, b]) => b.cost - a.cost)
              .slice(0, 5)
              .map(([name, m]) => ({
                name,
                cost: m.cost,
                calls: m.calls,
                inputTokens: m.inputTokens,
                outputTokens: m.outputTokens,
              }))
            return {
              date: d.date,
              cost: d.cost,
              calls: d.calls,
              inputTokens: d.inputTokens,
              outputTokens: d.outputTokens,
              cacheReadTokens: d.cacheReadTokens,
              cacheWriteTokens: d.cacheWriteTokens,
              topModels,
            }
          }
          const prov = d.providers[pf] ?? { calls: 0, cost: 0 }
          return {
            date: d.date,
            cost: prov.cost,
            calls: prov.calls,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            topModels: [],
          }
        })

        const optimize = opts.optimize === false ? null : await scanAndDetect(scanProjects, scanRange)
        console.log(JSON.stringify(await buildMenubarPayload(currentData, providers, optimize, dailyHistory)))
        return
      }

      if (opts.format === 'json') {
        const todayData = buildPeriodData('today', fp(await parseAllSessions(getDateRange('today').range, pf)))
        const monthData = buildPeriodData('month', fp(await parseAllSessions(getDateRange('month').range, pf)))
        const { code, rate } = getCurrency()
        const payload: {
          currency: string
          today: { cost: number; calls: number }
          month: { cost: number; calls: number }
          plan?: JsonPlanSummary
        } = {
          currency: code,
          today: { cost: Math.round(todayData.cost * rate * 100) / 100, calls: todayData.calls },
          month: { cost: Math.round(monthData.cost * rate * 100) / 100, calls: monthData.calls },
        }
        const planUsage = await getPlanUsageOrNull()
        if (planUsage) {
          payload.plan = toJsonPlanSummary(planUsage)
        }
        console.log(JSON.stringify(payload))
        return
      }

      const monthProjects = fp(await parseAllSessions(getDateRange('month').range, pf))
      console.log(renderStatusBar(monthProjects))
    })
}
