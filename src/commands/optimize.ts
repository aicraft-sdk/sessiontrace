import type { Command } from 'commander'
import chalk from 'chalk'
import { loadPricing } from '../models.js'
import { parseAllSessions } from '../parser.js'
import { runOptimize, scanAndDetect } from '../optimize.js'
import { getDateRange } from './_shared.js'
import { computeCacheReport } from '../optimize/cache-report.js'
import { buildSettingsRecommendations, type SettingsAdvisorResult } from '../optimize/settings-advisor.js'
import { defaultSettingsPath, mergeSettingsPatch, readSettingsFile, writeSettingsPatch } from '../optimize/settings-writer.js'
import { formatCost, formatTokens } from '../format.js'
import { recordOptimizeBoundary } from '../config.js'
import { readEnv } from '../env-names.js'

function printSettingsAdvisor(result: SettingsAdvisorResult, settingsPath: string): void {
  process.stdout.write('\n' + chalk.bold(`Recommended ${settingsPath} changes\n`))
  if (result.recommendations.length === 0) {
    process.stdout.write(chalk.dim('  Nothing to recommend — no settings.json-eligible waste found.\n\n'))
  } else {
    for (const rec of result.recommendations) {
      process.stdout.write(`\n  ${chalk.bold(rec.title)}\n`)
      process.stdout.write(`    ${chalk.cyan(JSON.stringify(rec.patch))}\n`)
      process.stdout.write(`    ${chalk.yellow(`~${formatTokens(rec.savingsTokens)} tokens saved`)} (diff itself: ~${formatTokens(rec.patchFootprintTokens)} tokens)\n`)
    }
    process.stdout.write('\n' + chalk.green(`  Total projected savings: ~${formatTokens(result.totalSavingsTokens)} tokens\n`))
  }
  if (result.skipped.length > 0) {
    process.stdout.write('\n' + chalk.dim('  Skipped (kept):\n'))
    for (const s of result.skipped) {
      process.stdout.write(chalk.dim(`    ${s.title} — ${s.reason}\n`))
    }
  }
  process.stdout.write('\n')
}

export interface SettingsAdvisorCommandOptions {
  period: string
  provider: string
  applySettings?: boolean
}

/**
 * Records the timestamp of a successful `optimize --apply-settings` write so
 * `sessiontrace holdout --since last-optimize` has a real boundary to read.
 * Best-effort: a failure here must never fail or change the exit code of the
 * `--apply-settings` run that already succeeded — the settings write is the
 * primary operation; this is a side-channel bookkeeping call.
 */
export async function recordOptimizeBoundaryOnApply(settingsPath: string, configPath?: string): Promise<boolean> {
  try {
    await recordOptimizeBoundary(new Date().toISOString(), settingsPath, configPath)
    return true
  } catch (e) {
    if (readEnv('VERBOSE') === '1') {
      process.stderr.write(`sessiontrace: failed to record optimize boundary (non-fatal) — ${e instanceof Error ? e.message : String(e)}\n`)
    }
    return false
  }
}

/**
 * Runs the `optimize --settings` / `--apply-settings` flow. Extracted from
 * register()'s action closure so it can be unit-tested directly against a
 * fixture settingsPath (including malformed-JSON fixtures) without touching
 * the real ~/.claude/settings.json.
 *
 * settings.json is read and validated BEFORE the (potentially slow, always
 * side-effecting-free-but-real-filesystem) session scan, so a malformed file
 * fails fast without needless work — and, combined with the try/catch below,
 * can never crash the process or reach writeSettingsPatch with an unvalidated
 * "current settings" view.
 */
export async function runSettingsAdvisorCommand(
  opts: SettingsAdvisorCommandOptions,
  settingsPath: string = defaultSettingsPath(),
): Promise<void> {
  const { range } = getDateRange(opts.period)
  try {
    // readSettingsFile is the SAME parser used by writeSettingsPatch below —
    // one source of truth for "does this file parse", so the advisor guard
    // and the actual write always see an identical view of settings.json.
    const currentSettings = await readSettingsFile(settingsPath)
    const projects = await parseAllSessions(range, opts.provider)
    const { findings } = await scanAndDetect(projects, range)
    const advisor = buildSettingsRecommendations(findings, currentSettings)
    printSettingsAdvisor(advisor, settingsPath)

    if (opts.applySettings) {
      if (advisor.recommendations.length === 0) {
        process.stdout.write('optimize --apply-settings: nothing to apply.\n')
      } else {
        const combinedPatch = advisor.recommendations.reduce(
          (acc, rec) => mergeSettingsPatch(acc, rec.patch),
          {} as Record<string, unknown>,
        )
        const result = await writeSettingsPatch(combinedPatch, settingsPath)
        const boundaryRecorded = await recordOptimizeBoundaryOnApply(settingsPath)
        if (boundaryRecorded) {
          process.stdout.write('optimize --apply-settings: recorded boundary for holdout --since last-optimize\n')
        } else {
          process.stdout.write(
            'optimize --apply-settings: warning: could not update the holdout boundary — `holdout --since last-optimize` may use a stale reference from an earlier run\n',
          )
        }
        const backupNote = result.backupPath ? ` (backup: ${result.backupPath})` : ' (no prior file — no backup needed)'
        process.stdout.write(`optimize --apply-settings: wrote ${result.path}${backupNote}\n`)
      }
    }
  } catch (e) {
    if (e instanceof SyntaxError) {
      process.stderr.write(`sessiontrace: ${settingsPath} contains invalid JSON — fix or remove it before using --apply-settings\n`)
    } else {
      process.stderr.write('sessiontrace: settings advisor unavailable — ' + (e instanceof Error ? e.message : String(e)) + '\n')
    }
    process.exitCode = 1
  }
}

export function register(program: Command): void {
  program
    .command('optimize')
    .description('Find token waste and get exact fixes')
    .option('-p, --period <period>', 'Analysis period: today, week, 30days, month, all', '30days')
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .option('--cache', 'Show cache efficiency report')
    .option('--settings', 'Show recommended ~/.claude/settings.json changes and projected token savings')
    .option('--apply-settings', 'Write the recommended settings.json changes (backs up to settings.json.bak first)')
    .action(async (opts) => {
      await loadPricing()
      const { range, label } = getDateRange(opts.period)
      const filter = { since: range.start.toISOString(), until: range.end.toISOString() }

      if (opts.settings || opts.applySettings) {
        await runSettingsAdvisorCommand(opts)
        return
      }

      if (opts.cache) {
        try {
          const report = await computeCacheReport(filter)
          const hitPct = (report.cacheHitRate * 100).toFixed(1)
          process.stdout.write(chalk.bold('Cache Efficiency Report\n'))
          process.stdout.write(`  Hit rate:     ${chalk.yellow(hitPct + '%')}\n`)
          process.stdout.write(`  Cache reads:  ${formatTokens(report.totalCacheReads)} tokens\n`)
          process.stdout.write(`  Cache writes: ${formatTokens(report.totalCacheCreations)} tokens\n`)
          process.stdout.write(`  Savings:      ${chalk.green(formatCost(report.cacheSavingsUSD))} (vs no-cache baseline)\n`)
          if (report.hottestSessions.length > 0) {
            process.stdout.write('\n' + chalk.bold('Top 5 Sessions by Cache Reads:\n'))
            for (const sess of report.hottestSessions) {
              const shortId = sess.sessionId.slice(0, 12)
              process.stdout.write(
                `  ${shortId}  reads: ${formatTokens(sess.cacheReads)}  writes: ${formatTokens(sess.cacheCreations)}  savings: ${formatCost(sess.savingsUSD)}\n`
              )
            }
          }
        } catch (e) {
          process.stderr.write('sessiontrace: cache report unavailable — ' + (e instanceof Error ? e.message : String(e)) + '\n')
          process.exitCode = 1
        }
        return
      }
      const projects = await parseAllSessions(range, opts.provider)
      await runOptimize(projects, label, range)
    })
}
