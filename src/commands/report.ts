import type { Command } from 'commander'
import { loadPricing } from '../models.js'
import { parseAllSessions, filterProjectsByName } from '../parser.js'
import { renderDashboard } from '../dashboard.js'
import { parseDateRangeFlags } from '../cli-date.js'
import type { DateRange } from '../types.js'
import {
  buildJsonReport,
  collect,
  getDateRange,
  runJsonReport,
  toPeriod,
} from './_shared.js'

export function register(program: Command): void {
  program
    .command('report', { isDefault: true })
    .description('Interactive usage dashboard')
    .option('-p, --period <period>', 'Starting period: today, week, 30days, month, all', 'week')
    .option('--from <date>', 'Start date (YYYY-MM-DD). Overrides --period when set')
    .option('--to <date>', 'End date (YYYY-MM-DD). Overrides --period when set')
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .option('--format <format>', 'Output format: tui, json', 'tui')
    .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
    .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
    .option('--refresh <seconds>', 'Auto-refresh interval in seconds (0 to disable)', parseInt, 30)
    .action(async (opts) => {
      let customRange: DateRange | null = null
      try {
        customRange = parseDateRangeFlags(opts.from, opts.to)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        console.error(`\n  Error: ${message}\n`)
        process.exit(1)
      }

      const period = toPeriod(opts.period)
      if (opts.format === 'json') {
        await loadPricing()
        if (customRange) {
          const label = `${opts.from ?? 'all'} to ${opts.to ?? 'today'}`
          const projects = filterProjectsByName(
            await parseAllSessions(customRange, opts.provider),
            opts.project,
            opts.exclude,
          )
          console.log(JSON.stringify(buildJsonReport(projects, label, 'custom'), null, 2))
        } else {
          await runJsonReport(period, opts.provider, opts.project, opts.exclude)
        }
        return
      }
      await renderDashboard(period, opts.provider, opts.refresh, opts.project, opts.exclude, customRange)
    })
}
