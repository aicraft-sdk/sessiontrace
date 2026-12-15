import {
  defaultScanner,
  TimelineAbortedError,
  TimelineTooLargeError,
  DEFAULT_TIMELINE_WINDOW_MS,
  type ScanMeta,
  type TimelineOptions,
  type TimelineQuery,
} from '../timeline/session-scan.js'
import type { TimelineEvent } from '../timeline/types.js'

// The TUI timeline shows the newest 24 rows, so it only needs recent events. Reading the whole
// history here (the retired readEvents + synthesizeClaudeTimeline merge) ran out of memory on a
// multi-GB capture store; the scanner's windowed read opens only files touched inside the window.
export const DASHBOARD_TIMELINE_WINDOW_MS = DEFAULT_TIMELINE_WINDOW_MS

/** Shown while the windowed read is in flight (the view is entered with an empty list). */
export const TIMELINE_LOADING_NOTICE = 'Loading timeline…'

/** Notice for a load that rejected outside the loader's own handling; carries the reason. */
export function timelineFailureNotice(err: unknown): string {
  return `Timeline unavailable: ${err instanceof Error ? err.message : String(err)}`
}

export type TimelineLoad = {
  events: TimelineEvent[]
  /** A short in-view message when the list is empty or incomplete for a reason the user can act on. */
  notice: string | null
}

export type TimelineLoaderDeps = {
  scanner?: { timeline(q?: TimelineQuery, o?: TimelineOptions): Promise<TimelineEvent[]> }
  now?: () => number
  signal?: AbortSignal
}

/**
 * Bounded replacement for the dashboard's load-everything timeline read. Never throws except to
 * propagate an abort (the caller cancelled and wants no result); a too-large or failed read comes
 * back as an empty list plus a notice the panel can show.
 */
export async function loadDashboardTimeline(deps: TimelineLoaderDeps = {}): Promise<TimelineLoad> {
  const scanner = deps.scanner ?? defaultScanner
  const nowMs = (deps.now ?? Date.now)()
  const hours = Math.round(DASHBOARD_TIMELINE_WINDOW_MS / 3_600_000)
  const meta: ScanMeta = { partial: false }
  try {
    const events = await scanner.timeline(
      { since: new Date(nowMs - DASHBOARD_TIMELINE_WINDOW_MS).toISOString() },
      { meta, ...(deps.signal ? { signal: deps.signal } : {}) },
    )
    // An empty window says so with the window length. It deliberately does not probe whether older
    // history exists: that would mean a second, unbounded read, and the panel's "run init-hooks" hint
    // is shown only when no notice is given at all.
    const notice = meta.partial
      ? 'Some timeline files could not be read; the list may be incomplete.'
      : events.length === 0 ? `No timeline events in the last ${hours} h.` : null
    return { events, notice }
  } catch (err) {
    if (err instanceof TimelineAbortedError) throw err
    if (err instanceof TimelineTooLargeError) {
      return {
        events: [],
        notice: `Timeline for the last ${hours} h is too large to show (over ${Math.round(err.limitBytes / 1048576)} MiB). Use the web timeline (sessiontrace serve) with a narrower range.`,
      }
    }
    return { events: [], notice: timelineFailureNotice(err) }
  }
}
