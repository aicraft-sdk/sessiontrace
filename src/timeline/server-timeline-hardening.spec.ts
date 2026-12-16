import { describe, it, expect, afterEach, vi } from 'vitest'
import { request, type Server } from 'http'
import { connect, type Socket } from 'net'
import type { AddressInfo } from 'net'
import { createServer, createLimiter, type ServerDeps } from './server.js'
import { parseTimelineQuery, type ScanMeta, type TimelineOptions } from './session-scan.js'
import type { TimelineEvent } from './types.js'

// Remediation specs for the serve-side findings: concurrency cap, abort on disconnect, JSON-only
// error bodies, partial header and stricter query parsing.

let server: Server | null = null
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>((r) => server!.close(() => r())); server = null }
})

type FakeScanner = NonNullable<ServerDeps['scanner']>
async function start(scanner: FakeScanner, extra: Partial<ServerDeps> = {}): Promise<string> {
  server = createServer({ scanner, ...extra })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}
const ev = (ts: string): TimelineEvent => ({ ts, sessionId: 's', projectId: 'p', cwd: '/p', hookType: 'UserPromptSubmit' })
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await sleep(10)
  expect(cond()).toBe(true)
}

describe('H3: timeline scans are capped and cancellable', () => {
  it('runs at most N scans at once; the queue overflow and the queue wait both answer 503 timeline_busy JSON', async () => {
    let active = 0
    let maxActive = 0
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const base = await start(
      { summaries: async () => [], timeline: async () => { active++; maxActive = Math.max(maxActive, active); await gate; active--; return [ev('2026-05-01T00:00:00.000Z')] } },
      { timelineLimits: { maxInFlight: 2, maxQueue: 1, waitMs: 80 } },
    )
    const calls = Array.from({ length: 5 }, () => fetch(`${base}/api/timeline.json?all=1`))
    await sleep(250) // past the queue wait: the queued one has timed out, the overflowing ones were refused at once
    release()
    const rs = await Promise.all(calls)
    const bodies = await Promise.all(rs.map(async (r) => ({ status: r.status, type: r.headers.get('content-type'), body: await r.json() as unknown })))
    const busy = bodies.filter((b) => b.status === 503)
    expect(bodies.filter((b) => b.status === 200)).toHaveLength(2)
    expect(busy).toHaveLength(3)
    for (const b of busy) {
      expect(b.type).toContain('application/json')
      expect(b.body).toMatchObject({ code: 'timeline_busy' })
      expect((b.body as { error: string }).error).toContain('busy')
    }
    expect(maxActive).toBe(2)
    expect((await fetch(`${base}/`)).status).toBe(200) // still serving
  })

  it('a queued request runs once a slot frees up within the wait', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let calls = 0
    const base = await start(
      { summaries: async () => [], timeline: async () => { calls++; if (calls === 1) await gate; return [] } },
      { timelineLimits: { maxInFlight: 1, maxQueue: 4, waitMs: 2000 } },
    )
    const first = fetch(`${base}/api/timeline.json?all=1`)
    await until(() => calls === 1)
    const second = fetch(`${base}/api/timeline.json?all=1`)
    await sleep(50)
    release()
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(200)
  })

  it('aborts the scan when the client disconnects', async () => {
    let sawAbort = false
    let started = false
    const base = await start({
      summaries: async () => [],
      timeline: (_q, opts?: TimelineOptions) => new Promise<TimelineEvent[]>((_resolve, reject) => {
        started = true
        opts?.signal?.addEventListener('abort', () => { sawAbort = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) })
      }),
    })
    const ac = new AbortController()
    const p = fetch(`${base}/api/timeline.json?all=1`, { signal: ac.signal }).catch(() => 'aborted')
    await until(() => started)
    ac.abort()
    expect(await p).toBe('aborted')
    await until(() => sawAbort)
    expect((await fetch(`${base}/`)).status).toBe(200)
  })
})

describe('H4/M5: errors are JSON with generic messages, never raw text', () => {
  it('a response too large to stringify is the 503 timeline_too_large JSON', async () => {
    const poison = { ts: '2026-05-01T00:00:00.000Z', toJSON(): never { throw new RangeError('Invalid string length') } }
    const base = await start({ summaries: async () => [], timeline: async () => [poison as unknown as TimelineEvent] })
    const r = await fetch(`${base}/api/timeline.json?all=1`)
    expect(r.status).toBe(503)
    expect(r.headers.get('content-type')).toContain('application/json')
    const body = await r.json() as { code: string; error: string }
    expect(body.code).toBe('timeline_too_large')
    expect(body.error).not.toContain('Invalid string length')
  })

  it('a loader failure answers 500 JSON with a generic message and no raw detail', async () => {
    const base = await start({ summaries: async () => [], timeline: async () => { throw new Error('secret path /Users/x/.claude boom') } })
    const r = await fetch(`${base}/api/timeline.json`)
    expect(r.status).toBe(500)
    expect(r.headers.get('content-type')).toContain('application/json')
    const text = await r.text()
    expect(text).not.toContain('secret')
    expect(JSON.parse(text)).toEqual({ error: 'failed to load the timeline', code: 'timeline_load_failed' })
  })

  it('an unexpected throw outside the handlers answers JSON through the outer catch, not text/plain', async () => {
    const base = await start({ summaries: async () => [], timeline: async () => [] })
    const u = new URL(base)
    // "//" is not a valid URL against any base: new URL() throws before any route runs.
    const r = await new Promise<{ status: number; type: string; text: string }>((resolve, reject) => {
      const req = request({ host: u.hostname, port: u.port, path: '//' }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), text }))
      })
      req.on('error', reject)
      req.end()
    })
    expect(r.status).toBe(500)
    expect(r.type).toContain('application/json')
    expect(JSON.parse(r.text)).toEqual({ error: 'internal server error', code: 'internal_error' })
  })
})

describe('partial snapshots are surfaced', () => {
  const partialScanner = (partial: boolean): FakeScanner => ({
    summaries: async (_now?: Date, meta?: ScanMeta) => { if (meta) meta.partial = partial; return [{ sessionId: 's', projectId: 'p', cwd: '/p', firstTs: 'a', lastTs: 'b', eventCount: 1, lastHookType: 'Stop', hasStop: true, isLive: false, hasLiveCapture: true }] },
    timeline: async (_q, opts?: TimelineOptions) => { if (opts?.meta) opts.meta.partial = partial; return [ev('2026-05-01T00:00:00.000Z')] },
  })

  it('sets X-Timeline-Partial: 1 on timeline.json and sessions.json when partial, keeping the array bodies', async () => {
    const base = await start(partialScanner(true))
    const t = await fetch(`${base}/api/timeline.json?all=1`)
    expect(t.headers.get('x-timeline-partial')).toBe('1')
    expect(Array.isArray(await t.json())).toBe(true)
    const s = await fetch(`${base}/api/sessions.json`)
    expect(s.headers.get('x-timeline-partial')).toBe('1')
    expect(Array.isArray(await s.json())).toBe(true)
  })

  it('omits the header when the snapshot is complete', async () => {
    const base = await start(partialScanner(false))
    expect((await fetch(`${base}/api/timeline.json?all=1`)).headers.get('x-timeline-partial')).toBeNull()
    expect((await fetch(`${base}/api/sessions.json`)).headers.get('x-timeline-partial')).toBeNull()
  })
})

describe('L1: parseTimelineQuery is strict', () => {
  const NOW = Date.parse('2026-10-06T12:00:00.000Z')
  const q = (qs: string) => parseTimelineQuery(new URL(`http://x/api/timeline.json${qs}`), NOW)

  it('accepts ?all=true as well as ?all=1', () => {
    expect(q('?all=true')).toEqual({})
    expect(q('?all=TRUE')).toEqual({})
    expect(q('?all=1')).toEqual({})
  })
  it('rejects non-ISO-shaped since/until such as since=1', () => {
    expect(q('?since=1')).toEqual({ error: 'since must be an ISO 8601 timestamp' })
    expect(q('?until=1700000000000')).toEqual({ error: 'until must be an ISO 8601 timestamp' })
    expect(q('?since=2026-01-01')).toEqual({ since: '2026-01-01T00:00:00.000Z' })
    expect(q('?since=2026-01-01T00:00:00.5Z')).toEqual({ since: '2026-01-01T00:00:00.500Z' })
  })
  it('rejects an inverted range', () => {
    expect(q('?since=2026-02-01T00:00:00Z&until=2026-01-01T00:00:00Z')).toEqual({ error: 'since must not be after until' })
  })
  it('the inverted range is a 400 JSON over HTTP', async () => {
    const base = await start({ summaries: async () => [], timeline: async () => [] })
    const r = await fetch(`${base}/api/timeline.json?since=2026-02-01T00:00:00Z&until=2026-01-01T00:00:00Z`)
    expect(r.status).toBe(400)
    expect(await r.json()).toEqual({ error: 'since must not be after until' })
  })
})

describe('cycle 2: the limiter slot is held until the response is gone', () => {
  const big = (): TimelineEvent[] => Array.from({ length: 48 }, (_, i) => ({ ...ev('2026-05-01T00:00:00.000Z'), cwd: 'x'.repeat(1 << 20), sessionId: `s${i}` }))
  const sockets: Socket[] = []
  afterEach(() => { for (const s of sockets.splice(0)) s.destroy() })
  // A raw client that sends the request and never reads: the response stays queued in the server.
  function stalledClient(base: string): Socket {
    const u = new URL(base)
    const s = connect(Number(u.port), u.hostname)
    sockets.push(s)
    s.pause()
    s.write('GET /api/timeline.json?all=1 HTTP/1.1\r\nHost: x\r\n\r\n')
    return s
  }
  const busy = async (base: string): Promise<number> => (await fetch(`${base}/api/timeline.json?all=1`)).status

  it('a client that does not read keeps the slot; closing it frees the slot', async () => {
    let calls = 0
    const base = await start(
      { summaries: async () => [], timeline: async () => { calls++; return big() } },
      { timelineLimits: { maxInFlight: 1, maxQueue: 1, waitMs: 100 } },
    )
    const s = stalledClient(base)
    await until(() => calls === 1)
    await sleep(300) // the scan is long done and res.end() was called; the bytes are still in the server
    expect(await busy(base)).toBe(503)
    s.destroy()
    await until(() => calls >= 1)
    await sleep(100)
    expect(await busy(base)).toBe(200)
  }, 20_000)

  it('a client that never reads is cut off by the write timeout, which frees the slot', async () => {
    const base = await start(
      { summaries: async () => [], timeline: async () => big() },
      { timelineLimits: { maxInFlight: 1, maxQueue: 1, waitMs: 100 }, responseTimeoutMs: 300 },
    )
    stalledClient(base)
    await sleep(100)
    expect(await busy(base)).toBe(503)
    const end = Date.now() + 5000
    let status = 503
    while (status === 503 && Date.now() < end) { await sleep(100); status = await busy(base) }
    expect(status).toBe(200)
  }, 20_000)
})

describe('cycle 3: the write timeout covers the write phase only', () => {
  const big = (): TimelineEvent[] => Array.from({ length: 48 }, (_, i) => ({ ...ev('2026-05-01T00:00:00.000Z'), cwd: 'x'.repeat(1 << 20), sessionId: `s${i}` }))
  const sockets: Socket[] = []
  afterEach(() => { vi.restoreAllMocks(); for (const s of sockets.splice(0)) s.destroy() })
  function stalledClient(base: string): Socket {
    const u = new URL(base)
    const s = connect(Number(u.port), u.hostname)
    sockets.push(s)
    s.pause()
    s.write('GET /api/timeline.json?all=1 HTTP/1.1\r\nHost: x\r\n\r\n')
    return s
  }

  it('a scan slower than the response timeout still answers 200 with its body', async () => {
    const base = await start(
      { summaries: async () => [], timeline: async () => { await sleep(300); return [ev('2026-05-01T00:00:00.000Z')] } },
      { responseTimeoutMs: 100 },
    )
    const r = await fetch(`${base}/api/timeline.json?all=1`)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual([ev('2026-05-01T00:00:00.000Z')])
  }, 20_000)

  it('a slow scan followed by a client that stops reading is still cut off, once, with one generic warning', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const base = await start(
      { summaries: async () => [], timeline: async () => { await sleep(200); return big() } },
      { timelineLimits: { maxInFlight: 1, maxQueue: 1, waitMs: 100 }, responseTimeoutMs: 300 },
    )
    stalledClient(base)
    await sleep(400) // scan done, body queued, the write timeout is running
    expect(await (async () => (await fetch(`${base}/api/timeline.json?all=1`)).status)()).toBe(503)
    const end = Date.now() + 5000
    let status = 503
    while (status === 503 && Date.now() < end) { await sleep(100); status = (await fetch(`${base}/api/timeline.json?all=1`)).status }
    expect(status).toBe(200)
    const logged = err.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('timed out'))
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('sessiontrace: serve:')
    expect(logged[0]).not.toContain('.ts:')
  }, 20_000)
})

describe('cycle 2: createLimiter refuses a pre-aborted request without waiting', () => {
  it('returns null at once, takes no slot and does not queue', async () => {
    const acquire = createLimiter({ maxInFlight: 1, maxQueue: 4, waitMs: 60_000 })
    const hold = await acquire(new AbortController().signal)
    expect(hold).not.toBeNull()
    const ac = new AbortController()
    ac.abort()
    const t0 = Date.now()
    expect(await acquire(ac.signal)).toBeNull()
    expect(Date.now() - t0).toBeLessThan(500)
    hold!()
    expect(await acquire(new AbortController().signal)).not.toBeNull() // slot accounting intact
  })
})
