// Endpoints and guards used by the desktop app (desktop/), which runs `serve` as its engine.
// Kept out of server.ts, which is close to its size cap.
import type { IncomingMessage, ServerResponse } from 'http'
import { basename } from 'path'
import type { LiveSessionRow } from '../live-sessions.js'
import { loadHistory, type FiredAlert } from '../alerts/history.js'

export const APP_SUMMARY_ROUTE = '/api/app/summary.json'

/** What the menu bar shows: today's cost and the sessions that are live right now. */
export type AppSummary = {
  generated: string
  currency: string
  // estimatedCost / estimatedCostUsd: the part of the cost that is an estimate (Cursor), 0 when none.
  today: { cost: number; estimatedCost: number; calls: number; sessions: number }
  // Alerts that fired in the last 24 hours (the menu bar shows a badge for them).
  alerts: { recent: number }
  live: { count: number; sessions: Array<{ sessionId: string; project: string; model: string; costUsd: number; estimatedCostUsd: number; status: string; lastTs: string }> }
}

export type AppSummaryDeps = {
  today: () => Promise<{ currency: string; overview: { cost: number; estimatedCost?: number; calls: number; sessions: number } }>
  live: () => Promise<LiveSessionRow[]>
  /** The fired-alert history, newest first. Optional: no history means no alerts. */
  alerts?: () => FiredAlert[]
  now?: () => number
}

const MAX_LIVE_ROWS = 10

export async function buildAppSummary(deps: AppSummaryDeps): Promise<AppSummary> {
  const [report, rows] = await Promise.all([deps.today(), deps.live()])
  const live = rows.filter((r) => r.status === 'live')
  const since = (deps.now?.() ?? Date.now()) - 24 * 60 * 60 * 1000
  const recent = (deps.alerts?.() ?? []).filter((a) => Date.parse(a.ts) >= since).length
  return {
    generated: new Date().toISOString(),
    currency: report.currency,
    today: { cost: report.overview.cost, estimatedCost: report.overview.estimatedCost ?? 0, calls: report.overview.calls, sessions: report.overview.sessions },
    alerts: { recent },
    live: {
      count: live.length,
      sessions: live.slice(0, MAX_LIVE_ROWS).map((r) => ({
        sessionId: r.sessionId,
        project: r.cwd ? basename(r.cwd) : '',
        model: r.modelName,
        costUsd: r.totalCostUsd,
        estimatedCostUsd: r.estimatedCostUsd ?? 0,
        status: r.status,
        lastTs: r.lastTs,
      })),
    },
  }
}

async function defaultDeps(): Promise<AppSummaryDeps> {
  const [{ loadTracker }, { buildTopSnapshot }] = await Promise.all([
    import('./server-tracker.js'),
    import('../live-sessions.js'),
  ])
  return { today: () => loadTracker('today', 'all'), live: () => buildTopSnapshot('all'), alerts: loadHistory }
}

/** GET /api/app/summary.json. Returns false when the path is not ours. */
export async function handleAppSummary(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
  deps?: AppSummaryDeps,
): Promise<boolean> {
  if (path !== APP_SUMMARY_ROUTE) return false
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'method not allowed' })
    return true
  }
  sendJson(res, 200, await buildAppSummary(deps ?? await defaultDeps()))
  return true
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * DNS-rebinding guard: a web page can point its own hostname at 127.0.0.1 and then read the
 * loopback server as same-origin. Browsers always send the name they resolved in Host, so
 * refusing any Host that is not a loopback name closes that hole. Opt-in (`serve --strict-host`)
 * because port forwards (Cursor cloud agents) may present another Host.
 */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(hostHeader.trim().toLowerCase())
  return m !== null && LOOPBACK_HOSTS.has(m[1] as string)
}
