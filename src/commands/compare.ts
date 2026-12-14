import type { Command } from 'commander'
import { loadPricing } from '../models.js'
import { renderCompare } from '../compare.js'
import { getDateRange } from './_shared.js'

export function register(program: Command): void {
  program
    .command('compare')
    .description('Compare two AI models side-by-side')
    .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all', 'all')
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .action(async (opts) => {
      await loadPricing()
      const { range } = getDateRange(opts.period)
      await renderCompare(range, opts.provider)
    })
}
