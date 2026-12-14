import type { Command } from 'commander'
import { renderDashboard } from '../dashboard.js'
import { collect, runJsonReport } from './_shared.js'

export function register(program: Command): void {
  program
    .command('month')
    .description('This month\'s usage dashboard')
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .option('--format <format>', 'Output format: tui, json', 'tui')
    .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
    .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
    .option('--refresh <seconds>', 'Auto-refresh interval in seconds (0 to disable)', parseInt, 30)
    .action(async (opts) => {
      if (opts.format === 'json') {
        await runJsonReport('month', opts.provider, opts.project, opts.exclude)
        return
      }
      await renderDashboard('month', opts.provider, opts.refresh, opts.project, opts.exclude)
    })
}
