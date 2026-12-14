import type { DateRange, ProjectSummary } from '../types.js'
import { cursorParsingEpoch, isCursorParsingClosed } from '../providers/cursor-flight.js'
import { resolveTimeFloor } from '../providers/cursor-db.js'

// Cursor: stale-while-revalidate with single flight, failure backoff and a non-blocking cold start.
// A Cursor parse can take minutes on a large state.vscdb (it runs in a worker thread, see providers/cursor.ts)
// while the page polls every 10 s and the 60 s result cache in providers.ts expires. So:
//   - an expired result is served at once and refreshed in the background (at most one Cursor parse in flight;
//     refreshes of different periods queue);
//   - ANY failed refresh keeps the stale result, is recorded by the provider (diagnostics), and is not retried
//     for a backoff window (5 min, doubling to 30 min) so a timeout cannot hit the big file every poll; a
//     server-shutdown abort is a quiet no-update without backoff;
//   - with nothing cached and `nonBlocking` (only the serve tracker route) the parse starts in the background and the
//     other providers are returned after a short grace period, with Cursor reported as loading; every other caller
//     waits for the parse; the caller must not store that answer in its own cache, so
//     the next request already includes Cursor once it completed.
// Other providers keep the plain TTL behaviour of providers.ts.

const RESULT_TTL_MS = 60_000
const MAX_ENTRIES = 10

export type CursorParse = (providerName: string, sources: Array<{ path: string; project: string }>, dateRange?: DateRange) => Promise<ProjectSummary[]>

const results = new Map<string, { data: ProjectSummary[]; ts: number }>()
const refreshes = new Map<string, Promise<ProjectSummary[] | null>>()
const backoffs = new Map<string, { failures: number; until: number }>()
const loadingKeys = new Set<string>()
let queue: Promise<unknown> = Promise.resolve()

export interface CursorRefreshTiming { backoffMs: number; backoffMaxMs: number; graceMs: number }
const DEFAULT_TIMING: CursorRefreshTiming = { backoffMs: 5 * 60_000, backoffMaxMs: 30 * 60_000, graceMs: 250 }
let timing: CursorRefreshTiming = DEFAULT_TIMING

/** Test seam: injects the backoff and grace durations (null restores the defaults). */
export function setCursorRefreshTimingForTesting(t: Partial<CursorRefreshTiming> | null): void {
  timing = t ? { ...DEFAULT_TIMING, ...t } : DEFAULT_TIMING
}

/** Test seam: forgets every Cursor result, backoff and loading marker. */
export function resetCursorStateForTesting(): void {
  results.clear()
  backoffs.clear()
  loadingKeys.clear()
}

/** Test seam: how many Cursor refreshes are queued or running (lets specs wait for background work, not for time). */
export function pendingCursorRefreshes(): number {
  return refreshes.size
}

/** True while the first Cursor parse of some window runs in the background with nothing to show yet. */
export function isCursorLoading(): boolean {
  return loadingKeys.size > 0
}

function keyOf(sources: Array<{ path: string }>, dateRange?: DateRange): string {
  const range = dateRange ? `${dateRange.start.getTime()}:${dateRange.end.getTime()}` : 'none'
  return `${sources.map((s) => s.path).join('|')}#${range}`
}

/**
 * The backoff belongs to what a failing parse actually reads: the database and the resolved window floor, not the
 * period that asked (today, week, 30 days and month all resolve to the same 35 day floor, so one failing parse
 * must not be repeated once per period). It is keyed by the floor's AGE in whole days, which is the same before and
 * after the UTC midnight that moves the floor by one day, so the rollover does not reset an active backoff.
 */
function windowKeyOf(sources: Array<{ path: string }>, dateRange?: DateRange): string {
  const now = Date.now()
  const floor = Date.parse(resolveTimeFloor(dateRange?.start.toISOString(), now))
  return `${sources.map((s) => s.path).join('|')}#age${Math.ceil((now - floor) / 86_400_000)}`
}

function refresh(
  parse: CursorParse,
  key: string,
  windowKey: string,
  providerName: string,
  sources: Array<{ path: string; project: string }>,
  dateRange?: DateRange,
): Promise<ProjectSummary[] | null> {
  if (isCursorParsingClosed()) return Promise.resolve(null) // the server closed: nothing may start
  const existing = refreshes.get(key)
  if (existing) return existing
  const myEpoch = cursorParsingEpoch()
  const run = async (): Promise<ProjectSummary[] | null> => {
    // queued behind another refresh, the server may have closed meanwhile: skip, no update, no backoff
    if (isCursorParsingClosed() || myEpoch !== cursorParsingEpoch()) return null
    try {
      const data = await parse(providerName, sources, dateRange)
      if (results.size >= MAX_ENTRIES && !results.has(key)) {
        const oldest = [...results.entries()].sort((a, b) => a[1].ts - b[1].ts)[0]
        if (oldest) results.delete(oldest[0])
      }
      results.set(key, { data, ts: Date.now() })
      backoffs.delete(windowKey)
      return data
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return null // shutdown: no update, no backoff
      const failures = (backoffs.get(windowKey)?.failures ?? 0) + 1
      const delay = Math.min(timing.backoffMs * 2 ** (failures - 1), timing.backoffMaxMs)
      backoffs.set(windowKey, { failures, until: Date.now() + delay })
      return null // the provider already recorded why (getCursorParseFailure)
    }
  }
  const flight = queue.then(run, run)
  queue = flight
  refreshes.set(key, flight)
  void flight.then(() => {
    refreshes.delete(key)
    loadingKeys.delete(key)
  })
  return flight
}

export async function parseCursorSources(
  parse: CursorParse,
  providerName: string,
  sources: Array<{ path: string; project: string }>,
  dateRange?: DateRange,
  nonBlocking = false,
): Promise<{ data: ProjectSummary[]; loading: boolean }> {
  const key = keyOf(sources, dateRange)
  const windowKey = windowKeyOf(sources, dateRange)
  const entry = results.get(key)
  if (entry && Date.now() - entry.ts < RESULT_TTL_MS) return { data: entry.data, loading: false }
  const backoff = backoffs.get(windowKey)
  const inBackoff = backoff !== undefined && Date.now() < backoff.until
  if (entry) {
    if (!inBackoff) void refresh(parse, key, windowKey, providerName, sources, dateRange)
    return { data: entry.data, loading: false } // stale-while-revalidate
  }
  if (inBackoff) return { data: [], loading: false } // failed recently: reported by the diagnostics, not retried yet
  const flight = refresh(parse, key, windowKey, providerName, sources, dateRange)
  // Only the serve tracker route can show a loading state. Every other caller (report, export, status, billing,
  // optimize, validate...) waits for the parse: still in the worker thread, so spinners keep running, and a failure
  // has already been written to stderr by the provider (reason included), never silently shown as zero usage.
  if (!nonBlocking) return { data: (await flight) ?? [], loading: false }
  let timer: ReturnType<typeof setTimeout> | undefined
  const grace = new Promise<'grace'>((resolve) => { timer = setTimeout(() => resolve('grace'), timing.graceMs) })
  const first = await Promise.race([flight, grace])
  clearTimeout(timer)
  if (first === 'grace') {
    loadingKeys.add(key)
    void flight.then(() => loadingKeys.delete(key))
    return { data: [], loading: true }
  }
  return { data: first ?? [], loading: false }
}
