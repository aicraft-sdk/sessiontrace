// `sessiontrace validate` — re-parses raw source data and compares against
// the daily cache to detect drift. Exits 0 when all deltas are within
// --tolerance (absolute USD); exits 1 when any diff exceeds tolerance.
// The `validateCore` export is also consumed by the /api/validate server
// endpoint so the same logic runs from both the CLI and the dashboard.
import type { Command } from 'commander'
import { loadDailyCache } from '../daily-cache.js'
import { parseAllSessions, clearSessionCache } from '../parser/providers.js'
import { aggregateProjectsIntoDays } from '../day-aggregator.js'

// ─── Public types ──────────────────────────────────────────────────────────

export type ValidateDiff = {
  bucket: string
  field: 'cost' | 'inputTokens' | 'outputTokens' | 'sessions'
  cached: number
  computed: number
  delta: number
}

export type ValidateOpts = {
  /** Session id to narrow scope (optional). */
  session?: string
  /** Provider filter: 'claude' | 'cursor' | 'all' (default 'all'). */
  provider?: string
  /** Absolute USD tolerance for cost diffs (default 0.001). */
  tolerance?: number
}

export type ValidateResult = {
  ok: boolean
  lastValidatedAt: string
  diffs: ValidateDiff[]
  /** The session id passed in opts, if any. */
  sampleSessionId?: string
  /** True when a specific provider returned no sessions (may be unavailable). */
  providerUnavailable?: boolean
  /** Diagnostic message when providerUnavailable is true. */
  message?: string
}

// ─── Core logic (re-used by CLI and /api/validate) ────────────────────────

export async function validateCore(opts: ValidateOpts = {}): Promise<ValidateResult> {
  const tolerance = opts.tolerance ?? 0.001
  const provider = opts.provider ?? 'all'
  const now = new Date()

  // Bypass the 60 s in-memory parseAllSessions cache by constructing a fresh
  // DateRange that produces a unique cache key (today ± 30 days window,
  // matching the dashboard "all time" default view).
  const end = new Date(now)
  end.setUTCHours(23, 59, 59, 999)
  const start = new Date(end)
  start.setUTCDate(start.getUTCDate() - 29)
  start.setUTCHours(0, 0, 0, 0)

  const providerFilter = provider === 'all' ? undefined : provider
  clearSessionCache()  // bypass 60-second in-memory cache to ensure fresh reparse
  const [cache, freshProjects] = await Promise.all([
    loadDailyCache(),
    parseAllSessions({ start, end }, providerFilter),
  ])

  if (freshProjects.length === 0 && providerFilter && providerFilter !== 'all') {
    return {
      ok: false,
      lastValidatedAt: now.toISOString(),
      diffs: [],
      providerUnavailable: true,
      message: `Provider '${providerFilter}' returned no sessions — may be unavailable or unconfigured. Run sessiontrace doctor for diagnostics.`,
    }
  }

  const freshDays = aggregateProjectsIntoDays(freshProjects)

  // Build lookup maps for O(1) comparison.
  const cachedByDate = new Map(cache.days.map(d => [d.date, d]))
  const computedByDate = new Map(freshDays.map(d => [d.date, d]))

  // Union of all date keys present in either source.
  const allDates = new Set([...cachedByDate.keys(), ...computedByDate.keys()])

  const diffs: ValidateDiff[] = []
  const FIELDS: Array<'cost' | 'inputTokens' | 'outputTokens' | 'sessions'> = [
    'cost', 'inputTokens', 'outputTokens', 'sessions',
  ]

  for (const date of allDates) {
    const cached = cachedByDate.get(date)
    const computed = computedByDate.get(date)

    for (const field of FIELDS) {
      const cachedVal = cached ? (cached[field] as number) : 0
      const computedVal = computed ? (computed[field] as number) : 0
      const delta = computedVal - cachedVal

      // For cost use the absolute-USD tolerance; for integer fields
      // (inputTokens, outputTokens, sessions) any non-zero difference is drift.
      const exceeded = field === 'cost'
        ? Math.abs(delta) > tolerance
        : delta !== 0

      if (exceeded) {
        diffs.push({ bucket: date, field, cached: cachedVal, computed: computedVal, delta })
      }
    }
  }

  const result: ValidateResult = {
    ok: diffs.length === 0,
    lastValidatedAt: now.toISOString(),
    diffs,
  }
  if (opts.session) result.sampleSessionId = opts.session
  return result
}

// ─── CLI rendering helpers ─────────────────────────────────────────────────

function printTable(diffs: ValidateDiff[]): void {
  const header = ['bucket', 'field', 'cached', 'computed', 'delta']
  const rows = diffs.map(d => [
    d.bucket,
    d.field,
    d.cached.toFixed(d.field === 'cost' ? 6 : 0),
    d.computed.toFixed(d.field === 'cost' ? 6 : 0),
    (d.delta >= 0 ? '+' : '') + d.delta.toFixed(d.field === 'cost' ? 6 : 0),
  ])

  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map(r => r[i]!.length))
  )

  const fmt = (row: string[]): string =>
    row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ')

  console.log(fmt(header))
  console.log(widths.map(w => '-'.repeat(w)).join('  '))
  for (const row of rows) console.log(fmt(row))
}

// ─── Commander registration ────────────────────────────────────────────────

export function register(program: Command): void {
  program
    .command('validate')
    .description('Re-parse raw source data and compare against the daily cache to detect drift')
    .option('--session <id>', 'narrow validation to a single session id')
    .option('--provider <name>', 'filter by provider: claude | cursor | all (default: all)')
    .option('--tolerance <n>', 'absolute USD tolerance for cost diffs (default: 0.001)', '0.001')
    .action(async (opts: { session?: string; provider?: string; tolerance: string }) => {
      const tolerance = parseFloat(opts.tolerance)
      if (Number.isNaN(tolerance) || tolerance < 0) {
        console.error('sessiontrace validate: --tolerance must be a non-negative number')
        process.exitCode = 1
        return
      }
      try {
        const result = await validateCore({ session: opts.session, provider: opts.provider, tolerance })
        if (result.message) console.log(result.message)
        if (result.diffs.length === 0 && !result.providerUnavailable) {
          console.log(`✓ All buckets match (tolerance=${tolerance}) · validated at ${result.lastValidatedAt}`)
        } else if (result.diffs.length > 0) {
          console.log(`⚠ Drift detected in ${result.diffs.length} bucket(s) · validated at ${result.lastValidatedAt}\n`)
          printTable(result.diffs)
          process.exitCode = 1
        } else if (result.providerUnavailable) {
          process.exitCode = 1
        }
      } catch (err) {
        console.error('sessiontrace validate: unexpected error —', (err as Error).message)
        process.exitCode = 1
      }
    })
}
