import type { Command } from 'commander'
import { runHoldoutCommand } from '../holdout/index.js'

export function register(program: Command): void {
  program
    .command('holdout')
    .description('Measured (not just estimated) token savings — before/after holdout comparison with a 95% confidence interval')
    .option('--since <boundary>', 'ISO timestamp or "last-optimize" (default: last-optimize)', 'last-optimize')
    .action(async (opts: { since?: string }) => {
      await runHoldoutCommand(opts)
    })
}
