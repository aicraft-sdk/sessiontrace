import { readOptimizeBoundary } from '../config.js'
import { eventTimeRange } from './query.js'
import type { DatabaseSyncInstance } from '../timeline/index/db.js'

export type BoundaryResolution = { ts: string; source: 'explicit' | 'last-optimize' }

// Strict ISO-8601 date-time-with-timezone format. JS's `new Date(string)`
// parser is asymmetric: a timezone-less date-time (e.g. '2026-04-15T00:00')
// is silently parsed as LOCAL time (not UTC), which can silently shift which
// side of the holdout boundary a session falls on. Requiring an explicit
// timezone (Z or +/-HH:MM) removes that ambiguity before `new Date()` is
// ever called. This regex alone cannot catch impossible calendar dates
// (e.g. day=30 in February) — see `isValidCalendarDate` below for that.
const ISO_TIMESTAMP_WITH_TZ =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

// `new Date(...)` silently rolls over impossible calendar dates instead of
// rejecting them (e.g. '2026-02-30' becomes March 2nd). Re-deriving the
// UTC year/month/day from the constructed date and comparing them back
// against the input's own components catches that silent rollover.
//
// `Date.UTC(year, ...)` (and the `new Date(...)` constructor) has a legacy
// two-digit-year special case: a `year` in [0, 99] is silently remapped to
// [1900, 1999], which would make this re-derivation always reject
// syntactically valid years 0000-0099. `setUTCFullYear` does NOT have that
// special case, so build the date via `setUTCFullYear` instead of
// `Date.UTC`/the constructor to re-derive correctly for those years too.
export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const d = new Date(0)
  d.setUTCFullYear(year, month - 1, day)
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

export async function resolveBoundary(
  since: string | undefined,
  db: DatabaseSyncInstance,
  configPath?: string,
): Promise<BoundaryResolution> {
  let ts: string
  let source: 'explicit' | 'last-optimize'

  if (since === undefined || since === 'last-optimize') {
    const recorded = await readOptimizeBoundary(configPath)
    if (!recorded) {
      throw new Error(
        'No optimization boundary found — run `optimize --apply-settings` first, or pass `--since <ISO timestamp>`.',
      )
    }
    ts = recorded.ts
    source = 'last-optimize'
  } else {
    const match = ISO_TIMESTAMP_WITH_TZ.exec(since)
    const invalidError = new Error(
      `Invalid --since value "${since}" — must be an ISO timestamp or "last-optimize".`,
    )
    if (!match) {
      throw invalidError
    }
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const hour = Number(match[4])
    // ISO-8601's legacy 'T24:00:00' end-of-day notation. `new Date(...)`
    // silently accepts exactly this form (hour=24, minute=0, second=0) and
    // rolls it over to midnight of the NEXT calendar day with no error —
    // any nonzero minute/second at hour=24 is already correctly rejected by
    // `new Date(...)` itself (produces Invalid Date), so this check is
    // narrowly scoped to the one silently-accepted 24:00:00 form.
    if (hour === 24) {
      throw invalidError
    }
    if (!isValidCalendarDate(year, month, day)) {
      throw invalidError
    }
    const parsed = new Date(since)
    if (Number.isNaN(parsed.getTime())) {
      throw invalidError
    }
    ts = parsed.toISOString()
    source = 'explicit'
  }

  const { earliest, latest } = eventTimeRange(db)
  if (earliest === null || latest === null) {
    throw new Error('No session history recorded yet — nothing to compare.')
  }
  if (ts <= earliest || ts >= latest) {
    throw new Error('boundary timestamp is outside the recorded session history.')
  }

  return { ts, source }
}
