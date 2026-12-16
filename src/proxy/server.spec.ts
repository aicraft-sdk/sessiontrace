import { describe, expect, it, afterEach, vi } from 'vitest'
import { createServer as createHttpServer, type Server } from 'node:http'
import { connect as connectNet, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'

import { startProxyServer } from './server.js'

const openServers: Server[] = []
const openProxies: Array<() => Promise<void>> = []

async function listenEphemeral(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  openServers.push(server)
  return (server.address() as AddressInfo).port
}

afterEach(async () => {
  for (const close of openProxies.splice(0)) await close()
  for (const s of openServers.splice(0)) await new Promise<void>((resolve) => s.close(() => resolve()))
  vi.restoreAllMocks()
})

describe('startProxyServer — forwarding + capture', () => {
  it('forwards the request to upstream, returns its response, and captures the parsed body', async () => {
    let receivedHeaders: Record<string, string | string[] | undefined> = {}
    const upstream = createHttpServer((req, res) => {
      receivedHeaders = req.headers
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, echoedModel: JSON.parse(raw).model }))
      })
    })
    const upstreamPort = await listenEphemeral(upstream)

    const { port, getCapturedRequests, close } = await startProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      port: 0,
    })
    openProxies.push(close)

    // Note: CRLF-in-header-value injection is exercised directly against
    // sanitizeForwardHeaders() in security.spec.ts — a real HTTP client
    // (fetch/undici here) already refuses to send such a value, and Node's
    // own HTTP wire parser treats embedded CR/LF as a line boundary before
    // req.headers is ever populated, so it cannot be reproduced end-to-end
    // through a real client. This test covers the hop-by-hop strip instead.
    // ('te' is chosen because undici's own fetch never sets it itself, unlike
    // 'connection', which undici auto-manages regardless of what we forward.)
    const body = { model: 'claude-sonnet-4-5', tools: [{ name: 'Bash', description: 'run stuff' }] }
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        te: 'trailers', // hop-by-hop — must not reach upstream
      },
      body: JSON.stringify(body),
    })

    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toEqual({ ok: true, echoedModel: 'claude-sonnet-4-5' })

    expect(receivedHeaders['te']).toBeUndefined()

    const captured = getCapturedRequests()
    expect(captured).toHaveLength(1)
    expect(captured[0]).toEqual(body)
  })

  it('applies OX security response headers to every proxied response', async () => {
    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })
    openProxies.push(close)

    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' })
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
  })
})

describe('startProxyServer — fail-closed error handling', () => {
  it('returns a generic 502 with no leaked error details when upstream is unreachable', async () => {
    const { port, close } = await startProxyServer({
      // Nothing listens here — guaranteed ECONNREFUSED.
      upstreamBaseUrl: 'http://127.0.0.1:1',
      port: 0,
      timeoutMs: 2000,
    })
    openProxies.push(close)

    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(502)
    const text = await res.text()
    expect(text).not.toMatch(/ECONNREFUSED/)
    expect(text).not.toMatch(/HOME=|PATH=/) // no process.env leakage
    expect(text.length).toBeLessThan(200)
  })

  it('fails closed (bounded response time) when upstream hangs past the configured timeout', async () => {
    const upstream = createHttpServer(() => {
      // Never respond — simulates a hung upstream.
    })
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      port: 0,
      timeoutMs: 100,
    })
    openProxies.push(close)

    const start = Date.now()
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' })
    const elapsed = Date.now() - start
    expect(res.status).toBe(502)
    expect(elapsed).toBeLessThan(2000)
  })

  it('rejects an oversized request body instead of buffering it unbounded', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      port: 0,
      maxRequestBodyBytes: 10,
    })
    openProxies.push(close)

    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      body: 'x'.repeat(1000),
    })
    expect(res.status).toBe(413)
  })
})

describe('startProxyServer — request stream error mid-body (readBoundedBody error path)', () => {
  it('logs a bounded, non-secret diagnostic and keeps the server alive for the next request when a client aborts mid-body', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })
    openProxies.push(close)

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    // Announce a body larger than what we actually send, then abruptly reset
    // the connection — this drives req's 'error' event (not 'end'), the
    // exact path readBoundedBody's req.on('error', ...) handler exists for.
    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write(
      'POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"partial":',
    )
    socket.destroy() // RST before the announced content-length is satisfied

    await new Promise<void>((resolve) => setTimeout(resolve, 150))

    // Server never crashed processing the aborted request — resolve() was
    // called instead of hanging, and a subsequent request on a fresh
    // connection still succeeds.
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(200)

    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(errPrinted).toMatch(/request stream error/)
    // Non-secret: never the captured body content, only a bounded error code.
    expect(errPrinted).not.toContain('partial')
  })
})

describe('startProxyServer — close() force-closes idle keep-alive connections immediately (no escalation needed)', () => {
  it('calls closeIdleConnections() and resolves promptly for a connection that has already gone idle', async () => {
    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    const upstreamPort = await listenEphemeral(upstream)
    const { server, port, close } = await startProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      port: 0,
      closeGracePeriodMs: 5000, // large — proves closeIdleConnections() alone was enough, no escalation needed
    })

    // Open a raw keep-alive connection and let it go idle after a complete
    // request/response — this mirrors a real agent HTTP client that holds a
    // persistent connection open. server.close() alone only fires its
    // callback once every open socket ends on its own; an idle-but-open
    // keep-alive connection can make this hang indefinitely without an
    // explicit closeIdleConnections() call.
    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const body = '{}'
    socket.write(
      `POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
    )
    await new Promise<void>((resolve) => socket.once('data', () => resolve()))
    // Give the connection a moment to genuinely settle into "idle" from
    // Node's perspective (response fully flushed, no pending request).
    await new Promise<void>((resolve) => setTimeout(resolve, 20))

    const closeIdleSpy = vi.spyOn(server, 'closeIdleConnections')
    const closeAllSpy = vi.spyOn(server, 'closeAllConnections')

    const start = Date.now()
    await close()
    const elapsed = Date.now() - start

    expect(closeIdleSpy).toHaveBeenCalled()
    // The already-idle connection is fully handled by closeIdleConnections()
    // alone — the grace-period escalation to closeAllConnections() never had
    // to fire, and close() resolved well before the (deliberately huge)
    // grace period would have elapsed.
    expect(closeAllSpy).not.toHaveBeenCalled()
    expect(elapsed).toBeLessThan(1000)

    socket.destroy()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })
})

describe('startProxyServer — close() escalates to closeAllConnections() after the grace period for a connection that cannot drain naturally', () => {
  it('logs a diagnostic and force-closes once the grace period elapses without server.close() having resolved on its own', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { server, port, close } = await startProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      port: 0,
      closeGracePeriodMs: 50,
    })

    // A connection that has sent a partial request and never completes it —
    // genuinely open, not idle (there's a pending, unfinished request on
    // it), and nothing will ever make it end naturally. closeIdleConnections()
    // does not touch it (it isn't idle) and server.close()'s own graceful
    // drain has nothing to wait for that will ever resolve — only the
    // grace-period escalation can ever terminate this connection.
    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write(
      'POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"partial":',
    )
    // Let Node's HTTP layer actually parse the headers and mark the
    // connection as having an active in-progress request before we start
    // shutting down — otherwise closeIdleConnections() can race a
    // brand-new, not-yet-parsed socket and treat it as idle.
    await new Promise<void>((resolve) => setTimeout(resolve, 50))

    const closeAllSpy = vi.spyOn(server, 'closeAllConnections')
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const start = Date.now()
    await close()
    const elapsed = Date.now() - start

    // Escalation is bounded by closeGracePeriodMs, not immediate. Node runs a timer by its own millisecond clock,
    // which can be up to 1 ms ahead of two Date.now() reads (CI saw 49 for a 50 ms grace period): allow that 1 ms.
    expect(elapsed).toBeGreaterThanOrEqual(49)
    expect(elapsed).toBeLessThan(1000)
    expect(closeAllSpy).toHaveBeenCalledTimes(1)

    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(errPrinted).toMatch(/grace period elapsed, force-closing/)

    socket.destroy()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })
})

describe('startProxyServer — close() does NOT kill a genuinely in-flight request against a slow-but-answering upstream (CRITICAL regression)', () => {
  it('drains the in-flight request to completion and delivers the real upstream response instead of a connection error', async () => {
    // Slow, but genuinely answering, upstream — distinct from the "hangs
    // forever" case already covered above. Regresses the round-1 fix, which
    // called closeAllConnections() unconditionally BEFORE server.close()'s
    // graceful drain got any chance to run, force-destroying every socket
    // including ones awaiting a real, imminent upstream response.
    const upstream = createHttpServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ real: true }))
      }, 500)
    })
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      port: 0,
      // Comfortably longer than the 500ms upstream delay: the natural drain
      // (request finishes, then the non-keepalive connection closes on its
      // own) must win before the grace-period escalation would ever need to
      // fire — proving the fix, not just a lucky race against a huge timer.
      closeGracePeriodMs: 3000,
    })

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const body = '{}'
    // Connection: close so the socket ends naturally as soon as the response
    // finishes, instead of sitting idle waiting for the grace-period timer —
    // this isolates "did the real response survive the drain" from "how long
    // does an idle keep-alive socket take to get force-closed".
    socket.write(
      `POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
    )

    const responseChunks: Buffer[] = []
    // Same @types/node/TS version-skew cast as server.ts's readBoundedBody()
    // — Buffer.concat() over an array of real Buffers is fine at runtime.
    const concatChunks = (): string =>
      Buffer.concat(responseChunks as unknown as Uint8Array<ArrayBufferLike>[]).toString('utf-8')
    const responseReceived = new Promise<string>((resolve) => {
      socket.on('data', (chunk: Buffer) => responseChunks.push(chunk))
      socket.on('end', () => resolve(concatChunks()))
      socket.on('close', () => resolve(concatChunks()))
    })

    // Call close() genuinely mid-flight: at ~100ms the upstream hasn't
    // answered yet (it answers at 500ms).
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    const closePromise = close()

    const raw = await responseReceived
    await closePromise

    // The real upstream response reached the client — not a connection
    // reset/error, which is what the round-1 regression produced.
    expect(raw).toContain('200')
    expect(raw).toContain('"real":true')

    // The natural drain succeeded well within the 3s grace period, so the
    // force-close escalation never had to fire.
    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(errPrinted).not.toMatch(/grace period elapsed/)

    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })
})

describe('startProxyServer — close() is idempotent (REM-FIX round 3, re-hunt round 2 HIGH)', () => {
  it('resolves both calls without rejecting when called sequentially (await first, then call second)', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })

    await expect(close()).resolves.toBeUndefined()
    await expect(close()).resolves.toBeUndefined()

    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })

  it('resolves both calls without rejecting when called concurrently (neither awaited first)', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { server, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })

    const closeSpy = vi.spyOn(server, 'close')

    const first = close()
    const second = close()

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    // The Nth call must return the SAME already-settled promise, never
    // re-invoke server.close() a second time.
    expect(closeSpy).toHaveBeenCalledTimes(1)

    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })
})

describe('startProxyServer — close() grace-timer re-checks settled after the async getConnections() gap (re-hunt round 2 + re-review round 2 MEDIUM)', () => {
  it('does not log "force-closing" or call closeAllConnections when settled flips true while getConnections() is still pending', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { server, close } = await startProxyServer({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      port: 0,
      closeGracePeriodMs: 5,
    })

    const closeAllSpy = vi.spyOn(server, 'closeAllConnections')
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    // Hold getConnections()'s callback pending until the test releases it —
    // reproducing "getConnections() is still in flight when server.close()'s
    // own callback fires and flips settled to true".
    let resolveGetConnectionsCalled: (() => void) | undefined
    const getConnectionsCalled = new Promise<void>((res) => {
      resolveGetConnectionsCalled = res
    })
    let releaseGetConnections: ((count: number) => void) | undefined
    vi.spyOn(server, 'getConnections').mockImplementation(((cb: (err: Error | null, count: number) => void) => {
      releaseGetConnections = (count: number) => cb(null, count)
      resolveGetConnectionsCalled?.()
      return server
    }) as typeof server.getConnections)

    // Hold server.close()'s own callback pending too, so the test controls
    // precisely when settled flips true relative to the pending
    // getConnections() call above.
    let releaseServerClose: (() => void) | undefined
    const realClose = server.close.bind(server)
    vi.spyOn(server, 'close').mockImplementation(((cb?: (err?: Error) => void) => {
      releaseServerClose = () => realClose(cb)
      return server
    }) as typeof server.close)

    const closePromise = close()

    // Wait for the grace timer to fire and call getConnections() (still
    // pending — its callback hasn't run yet).
    await getConnectionsCalled

    // Now let server.close()'s own callback fire — this sets settled = true
    // WHILE getConnections() above is still pending, exactly the race being
    // guarded against.
    releaseServerClose?.()
    await closePromise

    // Only now does the stale, already-pending getConnections() callback
    // finally run.
    releaseGetConnections?.(1)
    await new Promise<void>((resolve) => setTimeout(resolve, 20))

    expect(closeAllSpy).not.toHaveBeenCalled()
    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(errPrinted).not.toMatch(/force-closing/)

    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })
})

describe('startProxyServer — origin validation blocks scheme-relative/backslash SSRF request-targets (CRITICAL, REM-FIX round 4)', () => {
  it('rejects a scheme-relative //host/path request-target with 400 and never calls fetch toward the attacker host', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })
    openProxies.push(close)

    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    // A real Anthropic key on this request proves the intent: if the origin
    // check were missing, this header would be forwarded to evil.example.com
    // via sanitizeForwardHeaders (which correctly does NOT strip authorization
    // for normal forwarding).
    socket.write(
      'GET //evil.example.com/steal-key HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer sk-ant-REALKEY\r\nContent-Length: 0\r\n\r\n',
    )

    const raw = await new Promise<string>((resolve) => {
      socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf-8')))
    })
    socket.destroy()

    expect(raw).toMatch(/^HTTP\/1\.1 400/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects a backslash-style \\\\host\\path request-target the same way — origin never leaves the configured upstream', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })
    openProxies.push(close)

    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write('GET \\\\evil.example.com\\path HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n')

    const raw = await new Promise<string>((resolve) => {
      socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf-8')))
    })
    socket.destroy()

    // Whether Node's own HTTP parser rejects the malformed request-target
    // outright or our own origin check catches it, the invariant under test
    // is the same: the attacker host is never reached.
    expect(raw).toMatch(/^HTTP\/1\.1 400/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('startProxyServer — malformed request-target does not crash the process (CRITICAL, REM-FIX round 4)', () => {
  it('returns 400 for an unparseable request-target, produces no unhandled rejection, and keeps the server alive for the next request', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })
    openProxies.push(close)

    let unhandledRejectionSeen = false
    const onUnhandledRejection = (): void => {
      unhandledRejectionSeen = true
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    // `new URL('http://', upstreamBaseUrl)` throws — confirmed empirically —
    // because a bare scheme-plus-slashes request-target has no host.
    socket.write('GET http:// HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n')

    const raw = await new Promise<string>((resolve) => {
      socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf-8')))
    })
    socket.destroy()

    // Give the event loop a tick for any unhandled rejection to surface.
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    process.off('unhandledRejection', onUnhandledRejection)

    expect(raw).toMatch(/^HTTP\/1\.1 400/)
    expect(unhandledRejectionSeen).toBe(false)

    // Server stayed alive — a subsequent well-formed request on a fresh
    // connection still succeeds.
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(200)
  })
})

describe('startProxyServer — permanent server-level error handler survives past startup (HIGH, REM-FIX round 4)', () => {
  it('logs a diagnostic when the server emits an error event after startup, instead of silently swallowing it', async () => {
    const upstream = createHttpServer((_req, res) => res.end('{}'))
    const upstreamPort = await listenEphemeral(upstream)
    const { server, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })
    openProxies.push(close)

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const syntheticError = Object.assign(new Error('too many open files'), { code: 'EMFILE' })
    server.emit('error', syntheticError)

    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(errPrinted).toMatch(/EMFILE/)
  })
})

describe('startProxyServer — write-back guard when the client socket is already gone', () => {
  it('logs a diagnostic and skips the write instead of failing silently when the client disconnects before the response can be written back', async () => {
    const upstream = createHttpServer((_req, res) => {
      // Answers, but only after the client below has already disconnected.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      }, 200)
    })
    const upstreamPort = await listenEphemeral(upstream)
    const { port, close } = await startProxyServer({ upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`, port: 0 })
    openProxies.push(close)

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const socket: Socket = connectNet(port, '127.0.0.1')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const body = '{}'
    socket.write(
      `POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
    )
    // Disconnect well before the upstream's 200ms delayed response — by the
    // time the proxy is ready to write back, the client socket is gone.
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    socket.destroy()

    await new Promise<void>((resolve) => setTimeout(resolve, 300))

    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(errPrinted).toMatch(/client disconnected before the response could be written back/)

    // Server stayed alive — a subsequent request on a fresh connection still
    // succeeds (the silent write failure never crashed or wedged anything).
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(200)

    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })
})
