import type { Command } from 'commander'
import { exportCsv, exportJson, type PeriodExport } from '../export.js'
import { loadPricing } from '../models.js'
import { parseAllSessions, filterProjectsByName } from '../parser.js'
import type { ProjectSummary } from '../types.js'
import { collect, getDateRange, toDateString } from './_shared.js'

export function register(program: Command): void {
  program
    .command('export')
    .description('Export usage data to CSV or JSON (includes 1 day, 7 days, 30 days)')
    .option('-f, --format <format>', 'Export format: csv, json', 'csv')
    .option('-o, --output <path>', 'Output file path')
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
    .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
    .action(async (opts) => {
      await loadPricing()
      const pf = opts.provider
      const fp = (p: ProjectSummary[]) => filterProjectsByName(p, opts.project, opts.exclude)
      const periods: PeriodExport[] = [
        { label: 'Today', projects: fp(await parseAllSessions(getDateRange('today').range, pf)) },
        { label: '7 Days', projects: fp(await parseAllSessions(getDateRange('week').range, pf)) },
        { label: '30 Days', projects: fp(await parseAllSessions(getDateRange('30days').range, pf)) },
      ]

      if (periods.every(p => p.projects.length === 0)) {
        console.log('\n  No usage data found.\n')
        return
      }

      const defaultName = `sessiontrace-${toDateString(new Date())}`
      const outputPath = opts.output ?? `${defaultName}.${opts.format}`

      let savedPath: string
      try {
        if (opts.format === 'json') {
          savedPath = await exportJson(periods, outputPath)
        } else {
          savedPath = await exportCsv(periods, outputPath)
        }
      } catch (err) {
        // Protection guards in export.ts (symlink refusal, refusal of folders it did not export, etc.)
        // throw with a user-readable message. Print just the message, not the stack, so the CLI
        // doesn't spray its internals at the user.
        const message = err instanceof Error ? err.message : String(err)
        console.error(`\n  Export failed: ${message}\n`)
        process.exit(1)
      }

      console.log(`\n  Exported (Today + 7 Days + 30 Days) to: ${savedPath}\n`)
    })
}
