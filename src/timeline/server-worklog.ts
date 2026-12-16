// Work log HTTP routes (SPEC-0028, Decision 12). GET only, JSON only.
// These routes return task titles and can start recap CLI runs that spend the
// user's quota, so they use their own sender with NO access-control-allow-origin
// header and refuse any Host, request target or Origin that is not loopback and
// any cross-site request (cross-origin pages and DNS rebinding must not reach them). Existing routes keep their old behavior.
import type { IncomingMessage, ServerResponse } from 'http'
import { createWorklogService, type WorklogService } from '../worklog/service.js'
import { parseDayParams, parseInsightsParams, parseWeekParams } from './server-worklog-params.js'

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i

export function isLoopbackHost(host: string | undefined): boolean {
  if (typeof host !== 'string') return false
  const m = LOOPBACK_HOST_RE.exec(host)
  if (!m) return false
  if (m[2] === undefined) return true
  const port = Number(m[2])
  return port >= 1 && port <= 65535
}

/** True when an Origin header value is an http(s) origin on a loopback host. */
function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin)
    return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.host)
  } catch {
    return false
  }
}

function headerValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v.join(', ') : v
}

/**
 * Why a request must be refused before any work, or null when it may proceed.
 * Host alone is not enough: a cross-site page can fetch a loopback URL with a
 * loopback Host header, so browser-supplied provenance headers are checked too.
 * Absent headers (curl, same-origin navigation) are allowed.
 */
export function rejectReason(req: IncomingMessage): { status: number; error: string } | null {
  const hostCount = req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'host').length
  if (hostCount > 1) return { status: 400, error: 'duplicate host header' }
  if (!isLoopbackHost(req.headers.host)) return { status: 403, error: 'forbidden host' }
  const target = req.url ?? '/'
  if (!target.startsWith('/')) {
    // Absolute-form (or authority-form) request target: its authority must be loopback too.
    let authority = ''
    try { authority = new URL(target).host } catch { authority = '' }
    if (!isLoopbackHost(authority)) return { status: 403, error: 'forbidden host' }
  }
  const origin = headerValue(req.headers['origin'])
  if (origin !== undefined && !isLoopbackOrigin(origin)) return { status: 403, error: 'forbidden origin' }
  const site = headerValue(req.headers['sec-fetch-site'])
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    // same-site means another local app or port; only a (verified loopback) Origin makes that acceptable.
    if (!(site === 'same-site' && origin !== undefined)) return { status: 403, error: 'forbidden cross-site request' }
  }
  return null
}

export function sendPrivateJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

// Lazy, promise-memoized singleton: concurrent first requests build one
// service, and a failed build is cleared so the next request retries.
// worklog/deps.js pulls in the provider modules (they own the Claude/Cursor
// path helpers), and providers capture homedir() when first imported. It is
// therefore imported on first use, never statically, so a spec that imports
// this file before isolating HOME cannot load providers against the real home.
let servicePromise: Promise<WorklogService> | null = null

export function getWorklogService(): Promise<WorklogService> {
  servicePromise ??= import('../worklog/deps.js').then(async (m) => createWorklogService(await m.loadWorklogDeps()))
  const current = servicePromise
  current.catch(() => {
    if (servicePromise === current) servicePromise = null
  })
  return current
}

/** Server shutdown: stops the service's background indexing, if one was ever built. A later request builds a fresh one. */
export function closeWorklogService(): void {
  const current = servicePromise
  servicePromise = null
  current?.then((svc) => {
    // Nothing awaits this chain: a throw from close() would be an unhandled rejection at shutdown.
    try { svc.close() } catch (err) { console.error('[worklog] close failed:', err) }
  }, () => undefined)
}

/** Test-only: inject (or clear with null) the service used by server.ts. */
export function setWorklogServiceForTest(svc: WorklogService | null): void {
  servicePromise = svc ? Promise.resolve(svc) : null
}

export { MAX_HIDDEN_KEYS, MAX_HIDDEN_KEY_CHARS, MAX_HIDDEN_ENCODED_BYTES } from './server-worklog-params.js'

/**
 * Returns false when the path is not a work log route. Guard-then-work: Host
 * and method are checked before anything else, request validation before the
 * service is built, and every failure in here uses the private sender (never
 * the CORS one) with a generic message: no paths or error text reach the client.
 */
export async function handleWorklog(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  getSvc: () => Promise<WorklogService>,
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/worklog/')) return false
  const refused = rejectReason(req)
  if (refused) {
    sendPrivateJson(res, refused.status, { error: refused.error })
    return true
  }
  if (req.method !== 'GET') {
    sendPrivateJson(res, 405, { error: 'method not allowed' })
    return true
  }
  const route = url.pathname.slice('/api/worklog/'.length)
  const params = url.searchParams
  // Everything is validated before the service is built; a 400 never touches the sources.
  let run: ((svc: WorklogService) => Promise<unknown>) | null = null
  const bad = (error: string): boolean => {
    sendPrivateJson(res, 400, { error })
    return true
  }
  if (route === 'status.json') {
    run = (svc) => svc.status()
  } else if (route === 'day.json') {
    const p = parseDayParams(params)
    if (!p.ok) return bad(p.error)
    const { date, hidden, includeUnattributed, source } = p.value
    const opts = { ...(includeUnattributed ? { includeUnattributed } : {}), ...(source ? { source } : {}) }
    run = (svc) => (Object.keys(opts).length ? svc.day(date ?? svc.today(), hidden, opts) : svc.day(date ?? svc.today(), hidden))
  } else if (route === 'week.json') {
    const p = parseWeekParams(params)
    if (!p.ok) return bad(p.error)
    const { start, hidden, includeUnattributed, source } = p.value
    run = (svc) => svc.week(start ?? svc.today(), hidden, { includeUnattributed, ...(source ? { source } : {}) })
  } else if (route === 'insights.json') {
    const p = parseInsightsParams(params)
    if (!p.ok) return bad(p.error)
    const { range, project, hidden, includeUnattributed, source } = p.value
    run = (svc) => svc.insights(range, project, hidden, { includeUnattributed, ...(source ? { source } : {}) })
  }
  if (!run) {
    sendPrivateJson(res, 404, { error: 'unknown work log route' })
    return true
  }
  try {
    sendPrivateJson(res, 200, await run(await getSvc()))
  } catch (err) {
    console.error('[worklog] request failed:', err)
    sendPrivateJson(res, 500, { error: 'work log unavailable' })
  }
  return true
}
