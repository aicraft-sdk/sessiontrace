import chalk from 'chalk'
import { getDb } from '../timeline/index/db.js'
import type { DatabaseSyncInstance } from '../timeline/index/db.js'
import { formatTokens } from '../format.js'
import { resolveBoundary, type BoundaryResolution } from './boundary.js'
import { partitionedSessionTokenTotals } from './query.js'
import { describeWindow, welchTTest, type WindowStats } from './stats.js'

// Mirrors compare.tsx:17's LOW_DATA_THRESHOLD convention — this is a
// display-layer "low confidence" label threshold only, not a computation
// block (see Durable Decision 3 in the plan).
const LOW_DATA_THRESHOLD = 20

function lowDataWindowNames(control: WindowStats, treatment: WindowStats, threshold: number): string {
  const controlLow = control.n < threshold
  const treatmentLow = treatment.n < threshold
  if (controlLow && treatmentLow) return 'control and treatment windows'
  if (controlLow) return 'control window'
  return 'treatment window'
}

export function formatHoldoutReport(
  boundary: BoundaryResolution,
  control: WindowStats,
  treatment: WindowStats,
): string {
  const lines: string[] = []
  lines.push('')
  lines.push(`  ${chalk.bold('TokenTracker holdout comparison')}`)
  lines.push(chalk.dim(`  Boundary: ${boundary.ts} (source: ${boundary.source})`))
  lines.push('')
  lines.push(`  Control (before):   n=${control.n}  mean=${formatTokens(control.mean)} tokens  stddev=${formatTokens(control.stddev)}`)
  lines.push(`  Treatment (after):  n=${treatment.n}  mean=${formatTokens(treatment.mean)} tokens  stddev=${formatTokens(treatment.stddev)}`)
  lines.push('')

  if (control.n < 2 || treatment.n < 2) {
    lines.push(chalk.dim(`  Not enough session history in the ${lowDataWindowNames(control, treatment, 2)} to compare (need at least 2 sessions each).`))
  } else {
    const result = welchTTest(control, treatment)
    if (result.insufficientData) {
      // Should not happen given the n>=2 guard above, but formatted
      // defensively rather than assumed unreachable.
      lines.push(chalk.dim(`  ${result.reason}`))
    } else {
      const sign = result.meanDiff >= 0 ? '' : '-'
      const [low, high] = result.ci95
      lines.push(chalk.green(`  Measured delta: ${sign}${formatTokens(Math.abs(result.meanDiff))} tokens per session (95% CI: [${formatTokens(low)}, ${formatTokens(high)}])`))
      lines.push(chalk.dim(`  t(${result.df.toFixed(1)}) = ${result.tStat.toFixed(2)}, p = ${result.pValue.toFixed(3)}`))
      if (control.n < LOW_DATA_THRESHOLD || treatment.n < LOW_DATA_THRESHOLD) {
        lines.push(chalk.yellow(`  Low confidence — fewer than ${LOW_DATA_THRESHOLD} sessions in the ${lowDataWindowNames(control, treatment, LOW_DATA_THRESHOLD)}.`))
      }
    }
  }

  lines.push('')
  lines.push(chalk.dim('  Measured, retrospective natural-experiment comparison — not a randomized controlled holdout.'))
  lines.push('')
  return lines.join('\n')
}

export interface HoldoutCommandOptions {
  since?: string
}

export async function runHoldoutCommand(
  opts: HoldoutCommandOptions,
  db?: DatabaseSyncInstance,
  configPath?: string,
): Promise<void> {
  try {
    // getDb() must be evaluated inside the try, not as a default parameter
    // value -- default parameters are evaluated before the function body
    // (including this try block) runs, which would let getDb()'s documented
    // "callers must catch" throw contract (db.ts:212-215: SQLITE_CANTOPEN,
    // EACCES, disk full, unsupported Node version) escape uncaught
    // (REM-FIX, silent-failure-hunter finding).
    const activeDb = db ?? getDb()
    const boundary = await resolveBoundary(opts.since, activeDb, configPath)

    // Non-overlapping half-open windows with straddling-session exclusion —
    // see partitionedSessionTokenTotals in query.ts for the full rationale
    // (REM-FIX, silent-failure-hunter finding, commits a96c197/eb6f094).
    const { control: controlTotals, treatment: treatmentTotals } = partitionedSessionTokenTotals(boundary.ts, activeDb)
    const control = describeWindow(controlTotals)
    const treatment = describeWindow(treatmentTotals)

    process.stdout.write(formatHoldoutReport(boundary, control, treatment))
  } catch (e) {
    // Covers every throw point in this function's body, not just
    // resolveBoundary: getDb() (db.ts:212-215's documented "callers must
    // catch" contract), partitionedSessionTokenTotals/describeWindow, and
    // welchTTest's t-distribution calls (stats.ts:84-90) can all throw.
    // cli.ts uses sync program.parse() with no top-level .catch(), so an
    // uncaught rejection here would surface as a raw Node stack trace
    // instead of this CLI's established `tokentracker: <message>` +
    // exitCode=1 convention (REM-FIX, silent-failure-hunter finding).
    process.stderr.write(`tokentracker: ${e instanceof Error ? e.message : String(e)}\n`)
    process.exitCode = 1
  }
}
