import * as os from 'node:os'
import * as path from 'node:path'

import { SessionReadError } from './fs-utils.js'
import { defaultTimelineDir, listEventFiles, streamEventFile } from './timeline/store.js'
import { isTurnEnd } from './timeline/types.js'
import { parseAllSessions } from './parser/providers.js'
import { computeContextUsage } from './context-usage.js'
import { getShortModelName } from './models.js'

// ---------------------------------------------------------------------------
// Liveness rule — mirrors SessionScanner.summaries() in timeline/session-scan.ts.
// Both serve and top share this constant so the "live" definition stays
// consistent across the codebase.
// ---------------------------------------------------------------------------

export const LIVE_THRESHOLD_MS = 10 * 60 * 1000 // 10 minutes

// Burn-rate window: look at the last 30 minutes of calls to compute $/hr.
export const BURN_WINDOW_MS = 30 * 60 * 1000 // 30 minutes

export type SessionStatus = 'live' | 'idle' | 'stopped'

/**
 * Determine liveness of a session given its last event timestamp and whether
 * a Stop hook has fired.  Mirrors the rule in timeline/server.ts so both the
 * web timeline and `tt top` report the same status for the same session.
 *
 * @param lastTsMs  - Unix ms of the session's most-recent event.  NaN ⇒ idle.
 * @param hasStop   - true iff a Stop hook event exists for this session.
 * @param now       - current time in ms (injectable for testing, default Date.now()).
 */
export function getSessionStatus(
  lastTsMs: number,
  hasStop: boolean,
  now: number = Date.now(),
): SessionStatus {
  // A stop event always wins regardless of recency.
  if (hasStop) return 'stopped'
  const recent = !Number.isNaN(lastTsMs) && now - lastTsMs <= LIVE_THRESHOLD_MS
  return recent ? 'live' : 'idle'
}

// ---------------------------------------------------------------------------
// LiveSessionRow
// ---------------------------------------------------------------------------

export type LiveSessionRow = {
  sessionId: string
  cwd: string             // project path (show basename in TUI)
  modelName: string       // short display name
  inputTokens: number
  outputTokens: number
  totalCostUsd: number
  estimatedCostUsd?: number   // the part of totalCostUsd that is estimated (Cursor), absent when none
  burnRateUsdPerHour: number  // cost of recent calls / window (30 min)
  contextPct: number | null   // null if not computable
  status: SessionStatus
  lastTs: string
}

// ---------------------------------------------------------------------------
// Bounded liveness read
// ---------------------------------------------------------------------------

// Rows without cost data are dropped and cost data is read for the last 24 h, so a session whose
// live files have not been touched for 24 h can never surface: those files are not opened.
export const LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1000

export type Liveness = { lastTsMs: number; hasStop: boolean }
export type LivenessStats = {
  filesRead: number // live files streamed, cumulative
  eventsSeen: number // events streamed through the reducer, cumulative
  peakRetained: number // most entries in the merged per-session map after a read (the per-file cache is not counted): sessions, never events
}
/** Files in the LAST read() whose liveness is missing or stale: I/O failure (retried next read) or over the size cap (skipped). */
export type LivenessPartial = { unreadable: number; oversize: number }
export type LivenessReader = {
  read(sinceMs: number): Promise<Map<string, Liveness>>
  readonly stats: LivenessStats
  readonly partial: LivenessPartial
}

type FileLiveness = { sig: string; sessions: Map<string, Liveness>; oversize?: boolean }

/**
 * Streams the live-capture files modified since `sinceMs` into one {lastTsMs, hasStop} per session,
 * the same reduction the retired readEvents()-based loop made over the whole store. Per-file results
 * are cached by stat signature, so a repeat call (top's refresh loop) re-reads only files that changed.
 */
export function createLivenessReader(root: () => string = defaultTimelineDir): LivenessReader {
  const cache = new Map<string, FileLiveness>()
  const stats: LivenessStats = { filesRead: 0, eventsSeen: 0, peakRetained: 0 }
  const partial: LivenessPartial = { unreadable: 0, oversize: 0 }
  return {
    stats,
    partial,
    async read(sinceMs: number): Promise<Map<string, Liveness>> {
      const seen = new Set<string>()
      const merged = new Map<string, Liveness>()
      partial.unreadable = 0
      partial.oversize = 0
      for await (const f of listEventFiles(root())) {
        if (f.mtimeMs < sinceMs) continue
        seen.add(f.filePath)
        const sig = `${f.size}:${f.mtimeMs}:${f.ino}:${f.dev}`
        let entry = cache.get(f.filePath)
        if (!entry || entry.sig !== sig) {
          const sessions = new Map<string, Liveness>()
          let settled = false // true once this file's cache state was decided by a failed read
          try {
            // Strict: a failed or truncated stream must never be cached under this signature.
            for await (const e of streamEventFile(f.filePath, { strict: true })) {
              stats.eventsSeen++
              if (!e.sessionId) continue
              const tsMs = Date.parse(e.ts)
              const cur = sessions.get(e.sessionId)
              if (!cur) sessions.set(e.sessionId, { lastTsMs: Number.isNaN(tsMs) ? 0 : tsMs, hasStop: isTurnEnd(e.hookType) })
              else {
                if (!Number.isNaN(tsMs) && tsMs > cur.lastTsMs) cur.lastTsMs = tsMs
                if (isTurnEnd(e.hookType)) cur.hasStop = true
              }
            }
          } catch (err) {
            if (!(err instanceof SessionReadError)) throw err
            if (err.kind === 'oversize') {
              // Deterministic: remember it as skipped (the sig changes if it ever shrinks or grows).
              entry = { sig, sessions: new Map(), oversize: true }
              cache.set(f.filePath, entry)
              settled = true
            } else if (err.code === 'ENOENT') {
              cache.delete(f.filePath) // vanished between listing and read
              seen.delete(f.filePath)
              continue
            } else {
              partial.unreadable++ // retry next read: keep any previous entry (old liveness), cache nothing new
              if (!entry) continue
              settled = true
            }
          }
          if (!settled) {
            stats.filesRead++
            entry = { sig, sessions }
            cache.set(f.filePath, entry)
          }
        }
        if (!entry) continue // unreachable: every path above leaves an entry or continues
        if (entry.oversize) partial.oversize++
        for (const [id, l] of entry.sessions) {
          const cur = merged.get(id)
          if (!cur) merged.set(id, { ...l })
          else {
            if (l.lastTsMs > cur.lastTsMs) cur.lastTsMs = l.lastTsMs
            if (l.hasStop) cur.hasStop = true
          }
        }
      }
      for (const p of [...cache.keys()]) if (!seen.has(p)) cache.delete(p)
      stats.peakRetained = Math.max(stats.peakRetained, merged.size)
      return merged
    },
  }
}

const defaultLiveness = createLivenessReader()

export type TopDeps = {
  now?: number
  /** Live-capture dir; builds a reader over it (tests). Ignored when `liveness` is given. */
  timelineRoot?: string
  liveness?: LivenessReader
  /** Called after the liveness read when some live files were unreadable or oversize (liveness is then partial). */
  onPartial?: (partial: LivenessPartial) => void
  parse?: typeof parseAllSessions
  context?: (opts: { projectPath: string; source: 'claude'; modelContext: number }) => Promise<{ views: Array<{ percentFull: number }> }>
}

// ---------------------------------------------------------------------------
// buildTopSnapshot
// ---------------------------------------------------------------------------

/**
 * Build the data snapshot powering `sessiontrace top`.
 *
 * Strategy:
 *  1. Stream recent live-capture files (cached per file) → status per sessionId.
 *  2. Load cost data via parseAllSessions for today's window.
 *  3. Compute burn-rate from calls within the last BURN_WINDOW_MS.
 *  4. Compute context% (for live sessions only, max 5 concurrent).
 *  5. Merge into LiveSessionRow[].
 */
export async function buildTopSnapshot(provider = 'all', deps: TopDeps = {}): Promise<LiveSessionRow[]> {
  const now = deps.now ?? Date.now()
  const reader = deps.liveness
    ?? (deps.timelineRoot !== undefined ? createLivenessReader(() => deps.timelineRoot as string) : defaultLiveness)
  const parse = deps.parse ?? parseAllSessions
  const context = deps.context ?? computeContextUsage

  // --- 1. Timeline liveness (bounded: only live files touched in the last 24 h, cached per file) ---
  const liveness = await reader.read(now - LIVENESS_WINDOW_MS)
  if (reader.partial.unreadable > 0 || reader.partial.oversize > 0) deps.onPartial?.({ ...reader.partial })

  // --- 2. Cost data (today + past 24h) ---
  // Widen to 24h back so sessions that started yesterday afternoon are captured.
  const wideRange = {
    start: new Date(now - 24 * 60 * 60 * 1000),
    end: new Date(now + 60_000),
  }
  const projects = await parse(wideRange, provider === 'all' ? undefined : provider)

  // Build per-session cost index.
  type SessionData = {
    sessionId: string
    cwd: string
    modelName: string
    inputTokens: number
    outputTokens: number
    totalCostUsd: number
    estimatedCostUsd?: number
    recentCostUsd: number  // cost within BURN_WINDOW_MS
    lastTs: string
  }
  const sessionDataMap = new Map<string, SessionData>()

  for (const project of projects) {
    for (const sess of project.sessions) {
      // Pick the dominant model (highest cost model).
      let dominantModel = ''
      let maxCost = -1
      for (const [model, stats] of Object.entries(sess.modelBreakdown)) {
        if (stats.costUSD > maxCost) { maxCost = stats.costUSD; dominantModel = model }
      }

      // Compute cost of calls within burn window.
      const burnCutoffMs = now - BURN_WINDOW_MS
      let recentCostUsd = 0
      for (const turn of sess.turns) {
        const ts = turn.timestamp ? new Date(turn.timestamp).getTime() : 0
        if (ts >= burnCutoffMs) {
          for (const call of turn.assistantCalls) {
            recentCostUsd += call.costUSD
          }
        }
      }

      sessionDataMap.set(sess.sessionId, {
        sessionId: sess.sessionId,
        cwd: project.projectPath || project.project,
        modelName: getShortModelName(dominantModel || 'claude'),
        inputTokens: sess.totalInputTokens,
        outputTokens: sess.totalOutputTokens,
        totalCostUsd: sess.totalCostUSD,
        ...(sess.estimatedCostUSD ? { estimatedCostUsd: sess.estimatedCostUSD } : {}),
        recentCostUsd,
        lastTs: sess.lastTimestamp,
      })
    }
  }

  // --- 3. Merge liveness + cost data ---
  // Include sessions from either source within recency threshold.
  const merged = new Map<string, LiveSessionRow>()

  // From timeline events.
  for (const [sessionId, liv] of liveness) {
    const status = getSessionStatus(liv.lastTsMs, liv.hasStop, now)
    // Only show non-stopped sessions (or very recent stopped ones) from timeline.
    if (status === 'stopped' && now - liv.lastTsMs > LIVE_THRESHOLD_MS) continue
    const costData = sessionDataMap.get(sessionId)
    merged.set(sessionId, {
      sessionId,
      cwd: costData?.cwd ?? '',
      modelName: costData?.modelName ?? 'claude',
      inputTokens: costData?.inputTokens ?? 0,
      outputTokens: costData?.outputTokens ?? 0,
      totalCostUsd: costData?.totalCostUsd ?? 0,
      ...(costData?.estimatedCostUsd ? { estimatedCostUsd: costData.estimatedCostUsd } : {}),
      burnRateUsdPerHour: computeBurnRate(costData?.recentCostUsd ?? 0),
      contextPct: null,
      status,
      lastTs: costData?.lastTs ?? new Date(liv.lastTsMs).toISOString(),
    })
  }

  // From cost data (sessions with recent activity but no timeline hook data).
  for (const [sessionId, data] of sessionDataMap) {
    if (merged.has(sessionId)) continue
    const lastTsMs = data.lastTs ? Date.parse(data.lastTs) : NaN
    if (Number.isNaN(lastTsMs) || now - lastTsMs > LIVE_THRESHOLD_MS) continue
    // No timeline event → treat as live if within threshold (hooks may not be installed).
    merged.set(sessionId, {
      sessionId,
      cwd: data.cwd,
      modelName: data.modelName,
      inputTokens: data.inputTokens,
      outputTokens: data.outputTokens,
      totalCostUsd: data.totalCostUsd,
      ...(data.estimatedCostUsd ? { estimatedCostUsd: data.estimatedCostUsd } : {}),
      burnRateUsdPerHour: computeBurnRate(data.recentCostUsd),
      contextPct: null,
      status: 'live',
      lastTs: data.lastTs,
    })
  }

  // --- 4. Compute context% for live sessions (max 5 concurrent) ---
  const liveRows = Array.from(merged.values()).filter(r => r.status === 'live')
  const concurrencyLimit = 5
  const chunks: LiveSessionRow[][] = []
  for (let i = 0; i < liveRows.length; i += concurrencyLimit) {
    chunks.push(liveRows.slice(i, i + concurrencyLimit))
  }

  for (const chunk of chunks) {
    await Promise.all(chunk.map(async (row) => {
      try {
        const usage = await context({ projectPath: row.cwd, source: 'claude', modelContext: 200_000 })
        const view = usage.views[0]
        if (view) {
          row.contextPct = view.percentFull * 100
        }
      } catch {
        // Context computation is best-effort; leave as null on failure.
      }
    }))
  }

  // --- 5. Sort: live first, then idle, then stopped; each group desc by lastTs ---
  const statusOrder: Record<SessionStatus, number> = { live: 0, idle: 1, stopped: 2 }
  const rows = Array.from(merged.values())
    .sort((a, b) => {
      const sd = statusOrder[a.status] - statusOrder[b.status]
      if (sd !== 0) return sd
      return b.lastTs.localeCompare(a.lastTs)
    })
    .filter(r => r.cwd) // drop rows with no project info

  return rows
}

function computeBurnRate(recentCostUsd: number): number {
  // BURN_WINDOW_MS represents a 30-minute window.  Convert to hourly rate.
  const windowHours = BURN_WINDOW_MS / (60 * 60 * 1000)
  return recentCostUsd / windowHours
}
