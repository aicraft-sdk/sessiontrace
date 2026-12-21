import type { Command } from 'commander'
import { loadPricing } from '../models.js'
import { parseAllSessions, filterProjectsByName } from '../parser.js'
import { aggregateByBranch, type BranchReport } from '../branches.js'
import { formatCost } from '../currency.js'
import { collect, getDateRange } from './_shared.js'

export function formatBranchReport(report: BranchReport, label: string, limit: number): string {
  const lines: string[] = ['', `  Spend by git branch, ${label}`, '']
  if (report.rows.length === 0) {
    lines.push('  No branch data found. Claude Code records the git branch; other providers do not.', '')
  } else {
    const rows = report.rows.slice(0, limit)
    const w = Math.min(48, Math.max(...rows.map(r => r.branch.length), 6))
    lines.push(`  ${'Branch'.padEnd(w)}  ${'Cost'.padStart(10)}  ${'Calls'.padStart(6)}  ${'Sessions'.padStart(8)}  PRs`)
    for (const r of rows) {
      const cost = `${r.estimatedCostUSD > 0 ? '≈' : ''}${formatCost(r.costUSD)}`
      const prs = r.prNumbers.length > 0 ? r.prNumbers.map(n => `#${n}`).join(' ') : r.prsOpened > 0 ? `${r.prsOpened} opened` : ''
      lines.push(`  ${r.branch.slice(0, w).padEnd(w)}  ${cost.padStart(10)}  ${String(r.calls).padStart(6)}  ${String(r.sessions).padStart(8)}  ${prs}`)
    }
    if (report.rows.length > rows.length) lines.push(`  ... and ${report.rows.length - rows.length} more (use --limit or --format json)`)
    lines.push('')
  }
  if (report.unattributed.sessions > 0) {
    lines.push(`  ${formatCost(report.unattributed.costUSD)} across ${report.unattributed.sessions} sessions has no branch recorded (not Claude Code).`, '')
  }
  return lines.join('\n')
}

export function register(program: Command): void {
  program
    .command('branches')
    .description('Spend per git branch, with the PRs the agent worked on')
    .option('-p, --period <period>', 'Period: today, week, 30days, month, all', 'month')
    .option('--provider <provider>', 'Filter by provider: all, claude, codex, cursor', 'all')
    .option('--project <name>', 'Show only projects matching name (repeatable)', collect, [])
    .option('--exclude <name>', 'Exclude projects matching name (repeatable)', collect, [])
    .option('--limit <n>', 'Rows to show', (v: string) => parseInt(v, 10), 20)
    .option('--format <format>', 'Output format: text, json', 'text')
    .action(async (opts) => {
      await loadPricing()
      const { range, label } = getDateRange(opts.period)
      const projects = filterProjectsByName(await parseAllSessions(range, opts.provider), opts.project, opts.exclude)
      const report = aggregateByBranch(projects)
      if (opts.format === 'json') {
        console.log(JSON.stringify({ period: label, ...report }, null, 2))
        return
      }
      console.log(formatBranchReport(report, label, opts.limit))
    })
}
