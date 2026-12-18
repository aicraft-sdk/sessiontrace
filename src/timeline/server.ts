import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from 'http'
import type { TimelineEvent } from './types.js'
import { defaultScanner, parseTimelineQuery, TimelineTooLargeError, DEFAULT_MAX_TIMELINE_BYTES, type ScanMeta, type SessionScanner } from './session-scan.js'
import { HTML } from './web-html.js'
import type { Period } from '../commands/_shared.js'
import { loadTracker, loadTrackerProjects, buildSessionsIndex, buildSessionDetail } from './server-tracker.js'
import { getDb } from './index/db.js'
import { queryEvents } from './index/query.js'
import { diffSessions } from './diff.js'
import { getCachedSummary } from '../ai/summary.js'
import { handleParseProgress } from './server-progress.js'
import { handleWorklog, getWorklogService, closeWorklogService } from './server-worklog.js'
import { reopenCursorParsing, shutdownCursorParsing } from '../providers/cursor-flight.js'
import { handleCraftflow } from './server-craftflow.js'
import { handleHooksStatus, handleHooksInstall, handleHooksUninstall } from './server-hooks.js'
import { buildCostPayload, buildAnomaliesPayload, buildRoiPayload } from './server-cost.js'
import { withOutputPreviews } from './timeline-preview.js'
import { validateCore } from '../commands/validate.js'
import { handleAppSummary, isLoopbackHost } from './server-app.js'
import { buildSessionDebug } from './debug.js'
import { handleUpdate } from './server-update.js'
import { handleAlerts } from './server-alerts.js'
import { handleWorkflows } from './server-workflows.js'
import { handleSessionSearch } from './server-search.js'
import { handleCompare } from './server-compare.js'

const VALID_PERIODS: ReadonlySet<Period> = new Set<Period>(['today', 'week', '30days', 'month', 'all'])

// FIX-1 (Phase 01 review): the SQLite-only cutover broke golden parity for
// fresh installs — synth events are not present in the index until the user
// runs `sessiontrace reindex`. The /api/timeline.json + /api/sessions.json
// endpoints MUST return the merged JSONL+synth view so historical sessions
// remain visible without a manual reindex. The SQLite index becomes useful
// for the *new* Wave-2 search/filter/aggregate endpoints (which don't exist
// yet - they'll come in Phase 04/05). For Phase 01 we keep JSONL+synth as the source of truth for the existing endpoints.
//
// Note: indexAvailable() is kept (with a one-shot stderr warn — see FIX-5)
// so future indexed endpoints can opt-in. It is no longer called on the hot path in this file.
let warnedFallback = false
function indexAvailable(): boolean {
  try {
    const db = getDb()
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='events'`).get()
    return Boolean(row)
  } catch {
    if (!warnedFallback) {
      process.stderr.write('sessiontrace: SQLite index unavailable, falling back to JSONL+synth\n')
      warnedFallback = true
    }
    return false
  }
}

// loadTimelineFromIndex is retained for Wave-2 search/filter endpoints to
// adopt — Phase 01 keeps JSONL+synth as the source of truth for the
// existing endpoints to preserve golden parity (see FIX-1). Exported so it
// is not dead-stripped by the bundler and stays available to the next
// phase's authors.
export async function loadTimelineFromIndex(sessionFilter?: string | null): Promise<TimelineEvent[]> {
  const db = getDb()
  const filter: { sessions?: string[] } = {}
  if (sessionFilter) filter.sessions = [sessionFilter]
  return queryEvents(filter, db)
}

// Internal helper kept exported alongside loadTimelineFromIndex for the same
// reason. Hot-path endpoints in this phase do not call it directly.
export { indexAvailable as _indexAvailable }

function send(res: ServerResponse, status: number, body: string, contentType: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    ...headers,
  })
  res.end(body)
}

// Detail goes to the server's own stderr; clients only ever see generic bodies.
function logServerError(what: string, err: unknown): void {
  process.stderr.write(`sessiontrace: serve: ${what}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
}

const GENERIC_500 = { error: 'internal server error', code: 'internal_error' }

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  let body: string
  try {
    body = JSON.stringify(payload)
  } catch (err) {
    // an unserializable payload (a string past V8's limit, a cycle) is still a JSON 500, never a raw message
    logServerError('response serialization failed', err)
    send(res, 500, JSON.stringify(GENERIC_500), 'application/json; charset=utf-8')
    return
  }
  send(res, status, body, 'application/json; charset=utf-8', headers)
}

const partialHeaders = (meta: ScanMeta): Record<string, string> =>
  meta.partial ? { 'x-timeline-partial': '1', 'access-control-expose-headers': 'X-Timeline-Partial' } : {}

// A failed or oversized history load is the caller's 5xx, never the process's death.
function sendLoadError(res: ServerResponse, err: unknown, what: 'timeline' | 'sessions'): void {
  if (err instanceof TimelineTooLargeError) {
    sendJson(res, 503, { error: err.message, code: err.code })
    return
  }
  logServerError(`${what} load failed`, err)
  sendJson(res, 500, { error: `failed to load the ${what}`, code: `${what}_load_failed` })
}

// At most `maxInFlight` timeline scans at once: each can hold tens of MB of events plus its JSON, so
// parallel ?all=1 requests would multiply memory. A request waits at most `waitMs` for a slot (and at
// most `maxQueue` may wait); past that it is refused with a 503 the client can retry.
export type TimelineLimits = { maxInFlight: number; maxQueue: number; waitMs: number }
// One at a time by default: a scan that runs into the 128 MiB cap holds about 400 MB of heap objects
// at its peak, and measured on the real store two at once peaked near 900 MB.
const DEFAULT_TIMELINE_LIMITS: TimelineLimits = { maxInFlight: 1, maxQueue: 4, waitMs: 3000 }

export function createLimiter(limits: TimelineLimits): (signal: AbortSignal) => Promise<(() => void) | null> {
  let active = 0
  const waiters: Array<() => void> = []
  const makeRelease = (): (() => void) => {
    let done = false
    return () => {
      if (done) return
      done = true
      active--
      waiters.shift()?.()
    }
  }
  return (signal) => {
    if (signal.aborted) return Promise.resolve(null) // the client is already gone: no slot, no queue, no wait
    if (active < limits.maxInFlight) { active++; return Promise.resolve(makeRelease()) }
    if (waiters.length >= limits.maxQueue) return Promise.resolve(null)
    return new Promise((resolve) => {
      const leave = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        const i = waiters.indexOf(grant)
        if (i >= 0) waiters.splice(i, 1)
      }
      const grant = (): void => { leave(); active++; resolve(makeRelease()) }
      const onAbort = (): void => { leave(); resolve(null) }
      const timer = setTimeout(() => { leave(); resolve(null) }, limits.waitMs)
      signal.addEventListener('abort', onAbort, { once: true })
      waiters.push(grant)
    })
  }
}

// A timeline response that makes no progress for this long (a client that stopped reading) is cut off.
// The timeout is on socket inactivity, not total time, so a slow but moving download is not affected.
// It is armed only once the response is about to be written, never during the scan.
const DEFAULT_RESPONSE_TIMEOUT_MS = 30_000

export type ServerDeps = {
  scanner?: Pick<SessionScanner, 'summaries' | 'timeline'>
  timelineLimits?: TimelineLimits
  responseTimeoutMs?: number
  /** Refuse requests whose Host is not a loopback name (DNS-rebinding guard, `serve --strict-host`). */
  strictHost?: boolean
  /** Served by the desktop app (`serve --app`): the page points to the app's Settings instead of CLI commands. */
  app?: boolean
}

/** The dashboard page as the desktop app serves it: `data-app` switches the setup hints to the app's Settings. */
export function appHtml(): string {
  return HTML.replace('<html lang="en">', '<html lang="en" data-app="1">')
}

export function createServer(deps: ServerDeps = {}): Server {
  const scanner = deps.scanner ?? defaultScanner
  const acquireTimelineSlot = createLimiter(deps.timelineLimits ?? DEFAULT_TIMELINE_LIMITS)
  const responseTimeoutMs = deps.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS
  reopenCursorParsing() // a closed server shut Cursor parsing down for good; this one may use it
  const server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (deps.strictHost && !isLoopbackHost(req.headers.host)) {
        send(res, 421, 'misdirected request: this server only answers loopback host names', 'text/plain; charset=utf-8')
        return
      }
      const url = new URL(req.url ?? '/', 'http://x')
      const path = url.pathname
      if (await handleAppSummary(req, res, path, sendJson)) return
      if (path.startsWith('/api/alerts/') && await handleAlerts(req, res, url)) return
      if ((path.startsWith('/api/update/') || path.startsWith('/api/pricing/') || path.startsWith('/api/project-folders/')) && await handleUpdate(req, res, url, deps.app === true)) return
      if (path.startsWith('/api/worklog/') && await handleWorklog(req, res, url, getWorklogService)) return
      if (path === '/api/craftflow-metrics.json' && await handleCraftflow(req, res, url)) return
      if (path === '/api/timeline.json' || path === '/events.json') {
        // JSONL+synth stays the source (FIX-1). Without ?session=/?since= the answer is the last
        // 24 hours (?all=1 lifts that); ?session= scans only the files that contain the session.
        const q = parseTimelineQuery(url)
        if ('error' in q) { sendJson(res, 400, { error: q.error }); return }
        // The scan stops, and its slot frees, when the client goes away before the response is written.
        const ac = new AbortController()
        res.on('close', () => { if (!res.writableFinished) ac.abort() })
        const release = await acquireTimelineSlot(ac.signal)
        if (ac.signal.aborted) { release?.(); return }
        if (!release) {
          sendJson(res, 503, { error: 'timeline scans are busy; retry in a few seconds', code: 'timeline_busy' }, { 'retry-after': '3' })
          return
        }
        // The slot covers the whole life of the response, not just the scan: the JSON string and its Buffer
        // copy stay resident until the last byte is flushed, so a client that is slow to read must hold it.
        res.once('finish', release)
        res.once('close', release)
        // Socket inactivity is only meaningful once there is something to write: nothing is sent while the scan
        // runs, so the timeout stays off until just before the response is written (a long scan is not a stall).
        res.setTimeout(0)
        const armWriteTimeout = (): void => {
          res.setTimeout(responseTimeoutMs, () => {
            logServerError('timeline response timed out', `no write progress for ${responseTimeoutMs} ms, connection closed`)
            res.destroy()
          })
        }
        try {
          const meta: ScanMeta = { partial: false }
          let events: TimelineEvent[]
          try {
            events = await scanner.timeline(q, { signal: ac.signal, meta })
          } catch (err) {
            if (ac.signal.aborted) return
            armWriteTimeout()
            sendLoadError(res, err, 'timeline')
            return
          }
          if (ac.signal.aborted) return
          let body: string
          try {
            body = JSON.stringify(url.searchParams.get('outputs') === 'preview' ? withOutputPreviews(events) : events)
          } catch (err) {
            // V8 refuses a string past ~512 MB: the size cap should prevent it, but it must never be a text/plain 500.
            armWriteTimeout()
            sendLoadError(res, err instanceof RangeError ? new TimelineTooLargeError(DEFAULT_MAX_TIMELINE_BYTES) : err, 'timeline')
            return
          }
          armWriteTimeout()
          send(res, 200, body, 'application/json; charset=utf-8', partialHeaders(meta))
        } finally {
          if (!res.writableEnded) release() // returned without answering (an aborted client): nothing is left to flush
        }
        return
      }
      if (path === '/api/debug.json') {
        // The session debugger: the session's timeline events (one slot of the timeline limiter, like any scan)
        // plus its transcript, read on request.
        const session = url.searchParams.get('session') ?? ''
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(session)) { sendJson(res, 400, { error: 'session must be a session id' }); return }
        const ac = new AbortController()
        res.on('close', () => { if (!res.writableFinished) ac.abort() })
        const release = await acquireTimelineSlot(ac.signal)
        if (!release) {
          if (!ac.signal.aborted) sendJson(res, 503, { error: 'timeline scans are busy; retry in a few seconds', code: 'timeline_busy' }, { 'retry-after': '3' })
          return
        }
        try {
          const events = await scanner.timeline({ session }, { signal: ac.signal, meta: { partial: false } })
          if (ac.signal.aborted) return
          sendJson(res, 200, await buildSessionDebug(session, events))
        } catch (err) {
          if (!ac.signal.aborted) sendLoadError(res, err, 'timeline')
        } finally {
          release()
        }
        return
      }
      if (path === '/api/sessions.json') {
        // Summaries are aggregated per transcript file (bounded memory, cached by file stat); no
        // request ever holds the whole history.
        const meta: ScanMeta = { partial: false }
        let sessions: Awaited<ReturnType<typeof scanner.summaries>>
        try { sessions = await scanner.summaries(new Date(), meta) } catch (err) { sendLoadError(res, err, 'sessions'); return }
        sendJson(res, 200, sessions, partialHeaders(meta))
        return
      }
      if (path === '/api/workflows.json' && await handleWorkflows(req, res, url, sendJson)) return
      if (path === '/api/tracker.json') {
        const period = (url.searchParams.get('period') ?? 'week').toLowerCase()
        const provider = url.searchParams.get('provider') ?? 'all'
        if (!VALID_PERIODS.has(period as Period)) {
          sendJson(res, 400, { error: `period must be one of ${[...VALID_PERIODS].join(', ')}; got "${period}"` })
          return
        }
        const data = await loadTracker(period as Period, provider)
        sendJson(res, 200, data)
        return
      }
      if (path === '/api/tracker-sessions.json') {
        const period = (url.searchParams.get('period') ?? 'week').toLowerCase()
        const provider = url.searchParams.get('provider') ?? 'all'
        if (!VALID_PERIODS.has(period as Period)) {
          sendJson(res, 400, { error: `period must be one of ${[...VALID_PERIODS].join(', ')}; got "${period}"` })
          return
        }
        const projects = await loadTrackerProjects(period as Period, provider)
        sendJson(res, 200, buildSessionsIndex(projects))
        return
      }
      if (path === '/api/tracker-session.json') {
        const period = (url.searchParams.get('period') ?? 'week').toLowerCase()
        const provider = url.searchParams.get('provider') ?? 'all'
        const id = url.searchParams.get('id') ?? ''
        if (!id) { sendJson(res, 400, { error: 'id is required' }); return }
        if (!VALID_PERIODS.has(period as Period)) {
          sendJson(res, 400, { error: `period must be one of ${[...VALID_PERIODS].join(', ')}; got "${period}"` })
          return
        }
        const projects = await loadTrackerProjects(period as Period, provider)
        const detail = buildSessionDetail(projects, id)
        if (!detail) {
          // fall back to wider net: 'all' time, all providers — useful
          // when the user lands here from a deep link and the active
          // period filter excludes the session.
          const wider = await loadTrackerProjects('all', 'all')
          const fallback = buildSessionDetail(wider, id)
          if (!fallback) { sendJson(res, 404, { error: `session ${id} not found in any tracked period/provider` }); return }
          sendJson(res, 200, { ...fallback, _fallback: 'period=all&provider=all' })
          return
        }
        sendJson(res, 200, detail)
        return
      }
      if (path === '/api/compare.json') { await handleCompare(url, res, scanner, acquireTimelineSlot, sendJson, (err) => sendLoadError(res, err, 'timeline')); return }
      if (path === '/api/session-search.json') { await handleSessionSearch(url, res, scanner, acquireTimelineSlot, sendJson, (err) => sendLoadError(res, err, 'sessions')); return }
      if (path === '/api/search') {
        // /api/search?q=<text>&tools=Bash,Read&err=1&since=<iso>&tag=<tag>&session=<id>&limit=200
        try {
          const q = url.searchParams.get('q') ?? undefined
          const toolsParam = url.searchParams.get('tools')
          const err = url.searchParams.get('err')
          const since = url.searchParams.get('since') ?? undefined
          const tag = url.searchParams.get('tag')
          // tag: accepted but not forwarded — tag filter deferred to Phase 04+ (SQLite sessions table needed)
          void tag
          const session = url.searchParams.get('session')
          const limitParam = url.searchParams.get('limit') ?? '200'
          const limitNum = Number(limitParam)
          const safeLimit = Number.isFinite(limitNum) && limitNum >= 0 ? Math.min(Math.floor(limitNum), 1000) : 200
          // Validate `since` before using it — an invalid date string causes
          // `new Date(s).toISOString()` to throw RangeError → 500, not 400.
          if (since !== undefined && isNaN(Date.parse(since))) {
            sendJson(res, 400, { error: 'since must be an ISO 8601 timestamp' })
            return
          }
          const results = queryEvents({
            search: q || undefined,
            tools: toolsParam ? toolsParam.split(',').filter(Boolean) : undefined,
            errorsOnly: err === '1',
            since: since ? new Date(since).toISOString() : undefined,
            sessions: session ? [session] : undefined,
            limit: safeLimit,
          })
          sendJson(res, 200, results)
        } catch (searchErr) {
          sendJson(res, 500, { error: (searchErr as Error).message })
        }
        return
      }
      if (path === '/api/cost.json') {
        const sessionId = url.searchParams.get('session')
        if (!sessionId) {
          sendJson(res, 400, { error: 'session param is required' })
          return
        }
        try {
          const payload = await buildCostPayload(sessionId, scanner)
          sendJson(res, 200, payload)
        } catch (costErr) {
          sendJson(res, 500, { error: (costErr as Error).message })
        }
        return
      }
      if (path === '/api/anomalies.json') {
        const sessionId = url.searchParams.get('session')
        if (!sessionId) {
          sendJson(res, 400, { error: 'session param is required' })
          return
        }
        try {
          sendJson(res, 200, await buildAnomaliesPayload(sessionId, scanner))
        } catch (anomalyErr) {
          sendJson(res, 500, { error: (anomalyErr as Error).message })
        }
        return
      }
      if (path === '/api/parse-progress') {
        handleParseProgress(req, res)
        return
      }
      if (path === '/api/hooks/status') {
        await handleHooksStatus(req, res, url, sendJson)
        return
      }
      if (path === '/api/hooks/install') {
        await handleHooksInstall(req, res, sendJson)
        return
      }
      if (path === '/api/hooks/uninstall') {
        await handleHooksUninstall(req, res, sendJson)
        return
      }
      if (path === '/api/validate') {
        try {
          const session = url.searchParams.get('session') ?? undefined
          const provider = url.searchParams.get('provider') ?? undefined
          const tolStr = url.searchParams.get('tolerance')
          const tolerance = tolStr !== null ? Number(tolStr) : undefined
          if (tolerance !== undefined && (Number.isNaN(tolerance) || tolerance < 0)) {
            sendJson(res, 400, { error: 'tolerance must be a non-negative number' })
            return
          }
          const opts: Parameters<typeof validateCore>[0] = {}
          if (session !== undefined) opts.session = session
          if (provider !== undefined) opts.provider = provider
          if (tolerance !== undefined) opts.tolerance = tolerance
          const result = await validateCore(opts)
          sendJson(res, 200, result)
        } catch (validateErr) {
          sendJson(res, 500, { error: (validateErr as Error).message })
        }
        return
      }
      if (path === '/api/roi.json') {
        const sessionId = url.searchParams.get('session')
        if (!sessionId) {
          sendJson(res, 400, { error: 'session param is required' })
          return
        }
        try {
          sendJson(res, 200, await buildRoiPayload(sessionId, scanner))
        } catch (roiErr) {
          sendJson(res, 500, { error: (roiErr as Error).message })
        }
        return
      }
      if (path === '/api/diff') {
        const sessA = url.searchParams.get('a'), sessB = url.searchParams.get('b')
        if (!sessA || !sessB) { sendJson(res, 400, { error: 'a and b params are required' }); return }
        try {
          const eventsA = queryEvents({ sessions: [sessA], limit: 10000 })
          const eventsB = queryEvents({ sessions: [sessB], limit: 10000 })
          // H1: product-size guard — O(n*m) LCS blocks Node.js for 5–15s at 10k×10k.
          // Allow large-but-sparse sessions (small product) through; reject truly large pairs.
          if (eventsA.length * eventsB.length > 5_000_000) {
            sendJson(res, 400, { error: `Diff too large: ${eventsA.length}×${eventsB.length} events. Use sessions with fewer than 2000 events each for diff.` })
            return
          }
          const r = diffSessions(eventsA, eventsB)
          sendJson(res, 200, {
            sessionA: sessA, sessionB: sessB,
            result: { both: r.both, onlyA: r.onlyA, onlyB: r.onlyB },
            counts: { both: r.both.length, onlyA: r.onlyA.length, onlyB: r.onlyB.length },
          })
        } catch (diffErr) { sendJson(res, 500, { error: (diffErr as Error).message }) }
        return
      }
      if (path === '/api/summary.json') { const s2 = url.searchParams.get('session'); if (!s2) { sendJson(res, 400, { error: 'session param required' }); return } if (!/^[a-zA-Z0-9_-]{1,128}$/.test(s2)) { sendJson(res, 400, { error: 'invalid session id' }); return } const sm = await getCachedSummary(s2); sendJson(res, 200, { found: sm !== null, summary: sm }); return }
      if (path === '/' || path === '/index.html') {
        send(res, 200, deps.app ? appHtml() : HTML, 'text/html; charset=utf-8')
        return
      }
      send(res, 404, 'not found', 'text/plain; charset=utf-8')
    } catch (err) {
      logServerError('request failed', err)
      if (res.headersSent) { res.end(); return }
      sendJson(res, 500, GENERIC_500)
    }
  })
  // Background work must not outlive the server: work log indexing and the Cursor worker thread.
  server.once('close', () => { closeWorklogService(); shutdownCursorParsing() })
  return server
}

export async function listen(port: number, host: string = '127.0.0.1', deps: ServerDeps = {}): Promise<{ server: Server; port: number }> {
  const server = createServer(deps)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  const addr = server.address()
  const actual = typeof addr === 'object' && addr !== null ? addr.port : port
  return { server, port: actual }
}
