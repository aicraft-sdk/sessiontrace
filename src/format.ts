import chalk from 'chalk'
import type { ProjectSummary } from './types.js'

// eslint-disable-next-line no-control-regex
export const stripAnsi = (s: string) => s.replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '')

// Re-exported from currency.ts so existing imports from './format.js' keep working.
// The currency-aware version applies exchange rate and symbol automatically.
// Imported locally too since renderStatusBar below uses it directly.
import { formatCost } from './currency.js'
export { formatCost }

/** Mark for a cost that is wholly or partly estimated: '≈' when any of it is, '' otherwise. */
export function estimateMark(estimatedUSD: number | undefined): string {
  return estimatedUSD && estimatedUSD > 0 ? '≈' : ''
}

/** " (≈$3.10 estimated)" after a total that includes estimated calls, '' otherwise. Amounts in USD, shown converted. */
export function estimateNote(estimatedUSD: number | undefined): string {
  return estimatedUSD && estimatedUSD > 0 ? ` (≈${formatCost(estimatedUSD)} estimated)` : ''
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) {
    const k = (n / 1_000).toFixed(1)
    // 999_999 rounds to "1000.0": show it in the next unit instead.
    if (Number(k) < 1000) return `${k}K`
    return `${(n / 1_000_000).toFixed(1)}M`
  }
  return n.toString()
}

/// Returns YYYY-MM-DD for the given date in the process-local timezone. Cheaper than shelling
/// out to Intl.DateTimeFormat for every turn in a loop and avoids the UTC drift that bites
/// `Date.toISOString().slice(0,10)` whenever the user runs this between local midnight and
/// UTC midnight.
function localDateString(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function renderStatusBar(projects: ProjectSummary[]): string {
  const now = new Date()
  const today = localDateString(now)
  const monthStart = `${today.slice(0, 7)}-01`

  let todayCost = 0, todayCalls = 0, monthCost = 0, monthCalls = 0, todayEst = 0, monthEst = 0

  for (const project of projects) {
    for (const session of project.sessions) {
      for (const turn of session.turns) {
        if (turn.assistantCalls.length === 0) continue
        // Bucket by the first assistant call's local date -- the moment the cost was
        // incurred. Bucketing by `turn.timestamp` (the user message time) drops turns
        // that straddle midnight (user asked at 23:58, response arrived at 00:30) and
        // disagrees with parseAllSessions' dateRange filter which is also on assistant
        // time.
        const bucketTs = turn.assistantCalls[0]!.timestamp
        if (!bucketTs) continue
        const day = localDateString(new Date(bucketTs))
        const turnCost = turn.assistantCalls.reduce((s, c) => s + c.costUSD, 0)
        const turnCalls = turn.assistantCalls.length
        const turnEst = turn.assistantCalls.reduce((s, c) => s + (c.costIsEstimated ? c.costUSD : 0), 0)
        if (day === today) { todayCost += turnCost; todayCalls += turnCalls; todayEst += turnEst }
        if (day >= monthStart) { monthCost += turnCost; monthCalls += turnCalls; monthEst += turnEst }
      }
    }
  }

  const lines: string[] = ['']
  lines.push(`  ${chalk.bold('Today')}  ${chalk.yellowBright(estimateMark(todayEst) + formatCost(todayCost))}  ${chalk.dim(`${todayCalls} calls`)}    ${chalk.bold('Month')}  ${chalk.yellowBright(estimateMark(monthEst) + formatCost(monthCost))}  ${chalk.dim(`${monthCalls} calls`)}`)
  if (monthEst > 0) lines.push(chalk.dim(`  ≈ includes estimates: ${formatCost(monthEst)} this month (Cursor usage without exact counts, or Auto mode priced as Sonnet)`))
  lines.push('')

  return lines.join('\n')
}
