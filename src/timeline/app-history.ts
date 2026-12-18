// The menu bar's spend history: the last 7 days and this month against last month. Kept out of server-app.ts, which
// builds the rest of the summary. Days are UTC dates, like the dashboard's cost chart and `daily` figures.
import { loadPricing } from '../models.js'
import { parseAllSessions } from '../parser.js'
import { aggregateProjectsIntoDays, dateKey } from '../day-aggregator.js'

export type DayCost = { date: string; cost: number; estimatedCost: number }

export type SpendHistory = {
  /** The last 7 days ending today, oldest first, zero-filled. */
  week: { days: Array<{ date: string; cost: number }>; cost: number }
  month: {
    cost: number
    estimatedCost: number
    /** The whole of last month. */
    previousCost: number
    /** Last month up to the same day of the month as today, the fair comparison for a month in progress. */
    previousToDate: number
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

export function buildSpendHistory(days: DayCost[], now: Date): SpendHistory {
  const byDate = new Map<string, DayCost>(days.map((d) => [d.date, d]))
  const today = dateKey(now.toISOString())
  const week: SpendHistory['week']['days'] = []
  for (let i = 6; i >= 0; i--) {
    const date = dateKey(new Date(now.getTime() - i * DAY_MS).toISOString())
    week.push({ date, cost: byDate.get(date)?.cost ?? 0 })
  }
  const y = now.getUTCFullYear(), m = now.getUTCMonth()
  const prefix = (year: number, month: number) => `${year}-${String(month + 1).padStart(2, '0')}`
  const thisMonth = prefix(y, m)
  const prev = m === 0 ? prefix(y - 1, 11) : prefix(y, m - 1)
  const dom = Number(today.slice(8, 10))
  let cost = 0, estimatedCost = 0, previousCost = 0, previousToDate = 0
  for (const d of days) {
    if (d.date.startsWith(thisMonth)) { cost += d.cost; estimatedCost += d.estimatedCost }
    else if (d.date.startsWith(prev)) {
      previousCost += d.cost
      if (Number(d.date.slice(8, 10)) <= dom) previousToDate += d.cost
    }
  }
  return { week: { days: week, cost: week.reduce((s, d) => s + d.cost, 0) }, month: { cost, estimatedCost, previousCost, previousToDate } }
}

// The history changes slowly and costs a parse of up to two months of sessions, so the 60-second menu refresh reuses it.
const TTL_MS = 5 * 60 * 1000
let cached: { at: number; history: SpendHistory } | null = null

export async function loadSpendHistory(now: Date = new Date()): Promise<SpendHistory> {
  if (cached && now.getTime() - cached.at < TTL_MS) return cached.history
  await loadPricing()
  // From a day before last month began, so UTC dates at the edge are covered.
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 0)
  const projects = await parseAllSessions({ start, end: now }, 'all', { nonBlockingCursor: true })
  const history = buildSpendHistory(aggregateProjectsIntoDays(projects), now)
  cached = { at: now.getTime(), history }
  return history
}
