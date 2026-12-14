import type { Command } from 'commander'
import { existsSync } from 'fs'
import {
  loadUsageLedgerFromFile,
  resolveAiCraftUsageLedgerPath,
  summarizeUsageLedger,
} from '../usage-ledger.js'

export function register(program: Command): void {
  program
    .command('usage-ledger')
    .description(
      'Summarize @ai-craft/agent-loop JSONL usage (AICRAFT_USAGE_LOG or ~/.ai-craft/usage.jsonl)',
    )
    .option(
      '-f, --file <path>',
      'Path to usage.jsonl (overrides env and default ~/.ai-craft/usage.jsonl)',
    )
    .option('--json', 'Print machine-readable summary')
    .action((opts: { file?: string; json?: boolean }) => {
      const filePath = resolveAiCraftUsageLedgerPath(opts.file)
      if (!existsSync(filePath)) {
        console.error(`usage-ledger: file not found: ${filePath}`)
        process.exit(1)
      }
      const { records, skippedLines } = loadUsageLedgerFromFile(filePath)
      const rollup = summarizeUsageLedger(records)

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              path: filePath,
              parsedRows: records.length,
              skippedLines,
              ...rollup,
            },
            null,
            2,
          ),
        )
        return
      }

      console.log(`Usage ledger: ${filePath}`)
      console.log(
        `Parsed rows: ${records.length}${skippedLines > 0 ? ` (${skippedLines} non-JSON lines skipped)` : ''}`,
      )
      console.log(`Distinct runIds: ${rollup.distinctRunIds}`)
      console.log(`Estimated USD (cache-aware): $${rollup.totalUsdActual.toFixed(4)}`)
      console.log(`Hypothetical USD (no cache): $${rollup.totalUsdNoCache.toFixed(4)}`)
      console.log(`Cache savings (estimate): $${rollup.totalSavingsUsd.toFixed(4)}`)
      console.log('')
      console.log('By phase:')
      const phaseEntries = Object.entries(rollup.byPhase).sort((a, b) => b[1].usdActual - a[1].usdActual)
      for (const [phase, v] of phaseEntries) {
        console.log(
          `  ${phase}: ${v.rows} rows, $${v.usdActual.toFixed(4)} actual, $${v.savingsUsd.toFixed(4)} saved`,
        )
      }
      console.log('')
      console.log('By model (top 8 by spend):')
      const topModels = Object.entries(rollup.byModel)
        .sort((a, b) => b[1].usdActual - a[1].usdActual)
        .slice(0, 8)
      for (const [model, v] of topModels) {
        console.log(`  ${model}: ${v.rows} rows, $${v.usdActual.toFixed(4)}`)
      }
    })
}
