import type { Command } from 'commander'
import { loadPricing } from '../models.js'
import { parseAllSessions, filterProjectsByName } from '../parser.js'
import { renderDashboard } from '../dashboard.js'
import { getBillingPeriodRange } from '../date-range-filter.js'
import { readPlan } from '../config.js'
import type { DateRange } from '../types.js'
import { buildJsonReport, collect } from './_shared.js'
import { buildTagAttribution } from '../dashboard/attribution-panel.js'

export function register(program: Command): void {
  program
    .command('billing')
    .description('Show usage for the current billing period (uses plan reset day, or override with --from-day)')
    .option('--from-day <n>', 'Override the reset day (1-31)', (value: string) => {
      if (!/^\d+$/.test(value)) {
        console.error(`\n  --from-day must be a positive integer from 1 to 31; got "${value}".\n`)
        process.exit(1)
      }
      return parseInt(value, 10)
    })
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .option('--format <format>', 'Output format: tui, json', 'tui')
    .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
    .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
    .option('--tag <name>', 'Filter to sessions tagged with <name> (Phase 02). Lowercased + trimmed for matching. Cannot combine with --by-tag.')
    .option('--by-tag', 'Group ALL sessions by tag and print attribution table (non-interactive).')
    .option('--refresh <seconds>', 'Auto-refresh interval in seconds (0 to disable)', parseInt, 30)
    .action(async (opts: { fromDay?: number; provider: string; format: string; project: string[]; exclude: string[]; tag?: string; byTag?: boolean; refresh: number }) => {
      // H2: --by-tag and --tag are mutually exclusive. Fail early before any I/O.
      if (opts.byTag && opts.tag !== undefined) {
        process.stderr.write('Error: --by-tag and --tag are mutually exclusive\n')
        process.exitCode = 1
        return
      }

      // HIGH-3: validate --tag early (before any I/O) so we surface the error
      // even when no plan is configured. Empty or whitespace-only --tag values
      // are a user error: they silently drop the filter and show unfiltered data.
      if (opts.tag !== undefined && (typeof opts.tag !== 'string' || opts.tag.trim().length === 0)) {
        process.stderr.write('Error: --tag value cannot be empty\n')
        process.exitCode = 1
        return
      }

      // Resolve the reset day: --from-day overrides plan.resetDay; otherwise use the
      // saved plan's resetDay. If neither is available, error out with a helpful hint.
      let resetDay: number | undefined = opts.fromDay
      if (resetDay === undefined) {
        const plan = await readPlan()
        if (!plan || plan.id === 'none' || plan.resetDay === undefined) {
          console.error('\n  No plan configured. Set one with `sessiontrace plan set <id> --reset-day <n>`')
          console.error('  or override the reset day with `sessiontrace billing --from-day=<n>`.\n')
          process.exit(1)
        }
        resetDay = plan.resetDay
      }
      if (!Number.isInteger(resetDay) || resetDay < 1 || resetDay > 31) {
        const source = opts.fromDay !== undefined ? '--from-day' : 'saved plan reset day'
        console.error(`\n  ${source} must be an integer from 1 to 31; got ${resetDay}.\n`)
        process.exit(1)
      }

      const billingRange = getBillingPeriodRange(new Date(), resetDay)
      const range: DateRange = { start: billingRange.start, end: billingRange.end }

      // Phase 02: --tag filters sessions to those carrying the given tag.
      // Lowercased + trimmed for comparison (matches normalizeTag()).
      const tagFilter = opts.tag !== undefined ? opts.tag.trim().toLowerCase() : undefined

      // Phase 09: --by-tag groups ALL sessions by tag and prints an attribution table.
      // Semantics differ from --tag (filter): every session in the billing period is
      // bucketed by its tags; sessions with multiple tags appear in each bucket.
      if (opts.byTag) {
        try {
          await loadPricing()
          const allProjects = filterProjectsByName(
            await parseAllSessions(range, opts.provider),
            opts.project,
            opts.exclude,
          )
          const rows = buildTagAttribution(allProjects)
          const totalCost = allProjects.reduce((s, p) => s + p.totalCostUSD, 0)
          const totalSessions = allProjects.reduce((s, p) => s + p.sessions.length, 0)
          // H5 companion: hasMultiTag check is consistent with the panel heuristic —
          // if any session has multiple tags, double-counting occurred.
          const hasMultiTag = allProjects.some(p => p.sessions.some(s => (s.tags?.length ?? 0) > 1))

          console.log(`\n  ${billingRange.label} — per-tag attribution\n`)
          const hdr = ['Tag', 'Sessions', 'Tokens In', 'Tokens Out', 'Cost USD', '% of Total']
          const widths = [24, 10, 12, 12, 12, 10]
          function padCell(s: string, w: number) { return s.length > w ? s.slice(0, w) : s.padEnd(w) }
          console.log('  ' + hdr.map((h, i) => padCell(h, widths[i]!)).join('  '))
          console.log('  ' + widths.map(w => '-'.repeat(w)).join('  '))
          for (const row of rows) {
            console.log('  ' + [
              padCell(row.tag, widths[0]!),
              padCell(String(row.sessions), widths[1]!),
              padCell(String(row.tokensIn), widths[2]!),
              padCell(String(row.tokensOut), widths[3]!),
              padCell('$' + row.costUSD.toFixed(4), widths[4]!),
              padCell(row.pct.toFixed(1) + '%', widths[5]!),
            ].join('  '))
          }
          // M3: label clarifies this is the billing-period total, not the attribution sum.
          console.log(`\n  Total (billing period): ${totalSessions} sessions  $${totalCost.toFixed(4)}`)
          if (hasMultiTag) {
            console.log('\n  * Sessions with multiple tags are counted in each tag bucket. Sum may exceed total.')
          }
          console.log()
        } catch (err) {
          process.stderr.write(`sessiontrace: --by-tag attribution failed — ${err instanceof Error ? err.message : String(err)}\n`)
          process.exitCode = 1
        }
        return
      }

      if (opts.format === 'json') {
        await loadPricing()
        let projects = filterProjectsByName(
          await parseAllSessions(range, opts.provider),
          opts.project,
          opts.exclude,
        )
        if (tagFilter) {
          projects = filterByTag(projects, tagFilter)
          if (projects.length === 0) {
            // Empty result: print and exit 0. Matches `sessiontrace today`
            // semantics where an empty period is success, not failure.
            console.log(`No sessions tagged ${tagFilter}`)
            return
          }
        }
        const label = tagFilter
          ? `${billingRange.label} — tag: ${tagFilter}`
          : billingRange.label
        console.log(JSON.stringify(buildJsonReport(projects, label, 'billing'), null, 2))
        return
      }

      // TUI: --tag is a filter applied to the underlying data. We thread it
      // through by pre-filtering the dashboard's initial projects via a
      // reduced range — the dashboard itself doesn't accept a tag arg yet,
      // so for the TUI path we stay on the JSON code path when --tag is
      // present (the dashboard will pick up tags on auto-refresh from the
      // JSON metadata via parseAllSessions). Keep the TUI default flow when
      // no tag filter is requested.
      if (tagFilter) {
        await loadPricing()
        let projects = filterProjectsByName(
          await parseAllSessions(range, opts.provider),
          opts.project,
          opts.exclude,
        )
        projects = filterByTag(projects, tagFilter)
        if (projects.length === 0) {
          console.log(`No sessions tagged ${tagFilter}`)
          return
        }
        const label = `${billingRange.label} — tag: ${tagFilter}`
        console.log(JSON.stringify(buildJsonReport(projects, label, 'billing'), null, 2))
        return
      }
      await renderDashboard('month', opts.provider, opts.refresh, opts.project, opts.exclude, range)
    })
}

// Filter projects by tag: keep only sessions that have the matching tag,
// drop projects that end up with no sessions. Tags on the SessionSummary
// are populated by parseAllSessions via the metadata store.
function filterByTag(
  projects: Awaited<ReturnType<typeof parseAllSessions>>,
  tag: string,
): typeof projects {
  const out: typeof projects = []
  for (const p of projects) {
    const matchingSessions = p.sessions.filter((s) => (s.tags ?? []).includes(tag))
    if (matchingSessions.length === 0) continue
    out.push({
      ...p,
      sessions: matchingSessions,
      totalCostUSD: matchingSessions.reduce((sum, s) => sum + s.totalCostUSD, 0),
      totalApiCalls: matchingSessions.reduce((sum, s) => sum + s.apiCalls, 0),
    })
  }
  return out
}
