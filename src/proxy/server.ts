import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { sanitizeForwardHeaders, SECURITY_RESPONSE_HEADERS, HOP_BY_HOP_HEADERS } from './security.js'
import type { CapturedAnthropicRequest } from './analyze.js'

// ---------------------------------------------------------------------------
// Env var + default constants — all read once here, never inline elsewhere
// in this file (OX guideline: no scattered process.env.X through logic).
// ---------------------------------------------------------------------------

const UPSTREAM_ENV_VAR = 'TOKENTRACKER_PROXY_UPSTREAM'
const DEFAULT_UPSTREAM_BASE_URL = process.env[UPSTREAM_ENV_VAR] ?? 'https://api.anthropic.com'
const DEFAULT_PROXY_PORT = 7979
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000
const DEFAULT_MAX_CAPTURED_REQUESTS = 500
const DEFAULT_MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024
// Bounded wait, after server.close() begins its graceful drain, before we
// escalate to force-closing whatever connections remain. Long enough that a
// genuinely in-flight request against a slow-but-answering upstream (bounded
// itself by DEFAULT_UPSTREAM_TIMEOUT_MS / a caller's own timeoutMs) has a real
// chance to finish naturally; short enough that shutdown still has a hard
// ceiling instead of hanging forever on a stuck connection.
const DEFAULT_CLOSE_GRACE_PERIOD_MS = 3_000

export interface ProxyServerOptions {
  upstreamBaseUrl?: string
  port?: number
  host?: string
  timeoutMs?: number
  maxCapturedRequests?: number
  maxRequestBodyBytes?: number
  closeGracePeriodMs?: number
}

export interface ProxyServerHandle {
  server: Server
  port: number
  getCapturedRequests: () => CapturedAnthropicRequest[]
  close: () => Promise<void>
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, { ...SECURITY_RESPONSE_HEADERS, 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

/** Read the request body up to `maxBytes`. Rejects (413) instead of buffering unbounded. */
function readBoundedBody(req: IncomingMessage, res: ServerResponse, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let rejected = false

    req.on('data', (chunk: Buffer) => {
      if (rejected) return
      total += chunk.length
      if (total > maxBytes) {
        rejected = true
        sendJson(res, 413, { error: 'request body too large' })
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (rejected) return
      // Cast note: this project's pinned @types/node version declares
      // Buffer.slice()'s return type in a way that no longer structurally
      // satisfies TypeScript 5.9's now-generic Uint8Array<ArrayBufferLike>
      // parameter on Buffer.concat() — a known @types/node/TS version-skew
      // gap, not a real runtime mismatch (every element genuinely is a
      // Buffer, which is a Uint8Array).
      resolve(Buffer.concat(chunks as unknown as Uint8Array<ArrayBufferLike>[]))
    })

    req.on('error', (err) => {
      if (rejected) return
      rejected = true
      // Bounded, non-secret diagnostic only (error code, never the request
      // body) — satisfies the "no raw captured content in logs" rule while
      // still giving an operator something to act on.
      process.stderr.write(`tokentracker proxy: request stream error (${(err as NodeJS.ErrnoException).code ?? 'unknown'})\n`)
      // The socket may already be broken; sending a response can itself
      // throw. Best-effort only — either way we resolve(null) so the caller
      // never hangs waiting on this request.
      try {
        sendJson(res, 400, { error: 'request stream error' })
      } catch {
        // Socket already gone — nothing left to respond to.
      }
      resolve(null)
    })
  })
}

function forwardResponseHeaders(upstream: Response): Record<string, string> {
  const out: Record<string, string> = { ...SECURITY_RESPONSE_HEADERS }
  const hopByHop = new Set(HOP_BY_HOP_HEADERS)
  upstream.headers.forEach((value, key) => {
    if (hopByHop.has(key.toLowerCase())) return
    out[key] = value
  })
  return out
}

/**
 * Local HTTP proxy: forwards every request to the real Anthropic API,
 * captures a best-effort JSON-parsed copy of each request body for later
 * `tokentracker proxy` ranking/calibration, and fails closed (bounded
 * timeout, generic error response, no err/env leakage) on any upstream
 * failure. See security.ts for the header-injection guard this relies on.
 */
export async function startProxyServer(opts: ProxyServerOptions = {}): Promise<ProxyServerHandle> {
  const upstreamBaseUrl = opts.upstreamBaseUrl ?? DEFAULT_UPSTREAM_BASE_URL
  const timeoutMs = opts.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS
  const maxCaptured = opts.maxCapturedRequests ?? DEFAULT_MAX_CAPTURED_REQUESTS
  const maxRequestBodyBytes = opts.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES
  const closeGracePeriodMs = opts.closeGracePeriodMs ?? DEFAULT_CLOSE_GRACE_PERIOD_MS
  // Computed once, outside the per-request handler: the ONLY origin this
  // proxy is ever allowed to forward to. `new URL(req.url ?? '/', upstreamBaseUrl)`
  // resolves a scheme-relative request-target (`//host/path`) as an ABSOLUTE
  // URL override per the WHATWG URL spec, not a relative path — so without
  // this check, a local process could redirect the forwarded request
  // (headers, including a real Authorization: Bearer key, included) to an
  // attacker-controlled host. See the origin check in handleRequest below.
  const expectedUpstreamOrigin = new URL(upstreamBaseUrl).origin

  const captured: CapturedAnthropicRequest[] = []

  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res)
  })

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBoundedBody(req, res, maxRequestBodyBytes)
    if (body === null) return // already responded (413) or connection dropped

    if (captured.length < maxCaptured) {
      try {
        const parsed = JSON.parse(body.toString('utf-8')) as CapturedAnthropicRequest
        captured.push(parsed)
      } catch {
        // Non-JSON or unparseable body — nothing to capture, still forward it.
      }
    }

    // Mirrors readBoundedBody's stream-error pattern: fail closed with a
    // generic 400, no err.message leakage, on any unparseable request-target
    // (e.g. `GET http:// HTTP/1.1` — confirmed to throw synchronously here).
    // Without this try/catch, the throw would reject handleRequest's promise
    // with nothing to catch it (it's invoked via `void handleRequest(...)`
    // with no .catch()), producing an unhandled promise rejection that
    // crashes the whole proxy process.
    let upstreamUrl: URL
    try {
      upstreamUrl = new URL(req.url ?? '/', upstreamBaseUrl)
    } catch {
      sendJson(res, 400, { error: 'invalid request target' })
      return
    }

    // SSRF guard: reject any request-target that resolves to a different
    // origin than the configured upstream (see expectedUpstreamOrigin above).
    // No fetch is attempted on mismatch.
    if (upstreamUrl.origin !== expectedUpstreamOrigin) {
      sendJson(res, 400, { error: 'invalid request target' })
      return
    }

    const forwardHeaders = sanitizeForwardHeaders(req.headers)

    let responseStatus: number
    let responseHeaders: Record<string, string>
    let responseBody: Buffer
    try {
      const upstreamResponse = await fetch(upstreamUrl, {
        method: req.method,
        headers: forwardHeaders,
        // Same @types/node/TS version-skew cast as above — Buffer is a
        // valid fetch BodyInit at runtime (Node's undici accepts it).
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : (body as unknown as BodyInit),
        signal: AbortSignal.timeout(timeoutMs),
      })
      responseStatus = upstreamResponse.status
      responseHeaders = forwardResponseHeaders(upstreamResponse)
      responseBody = Buffer.from(await upstreamResponse.arrayBuffer())
    } catch {
      // Fail closed: never surface err.message, err.stack, or process.env
      // to the client — only a fixed, generic message. Real cause (timeout
      // vs refused vs DNS failure) is not distinguishable to the caller by
      // design; operators can inspect server-side logs if needed.
      sendJson(res, 502, { error: 'upstream request failed' })
      return
    }

    // The client socket can be gone by the time we're ready to write back
    // (client disconnected while we were waiting on a slow upstream, or the
    // shutdown grace period force-closed it — see close() below). Node does
    // NOT throw synchronously and does NOT emit a res 'error' event for a
    // write against an already-destroyed response — it silently drops the
    // write. Check proactively instead of relying on try/catch alone, so
    // this doesn't fail silently with zero diagnostic.
    if (res.writableEnded || res.destroyed || res.socket?.destroyed) {
      process.stderr.write('tokentracker proxy: client disconnected before the response could be written back\n')
      return
    }

    try {
      res.writeHead(responseStatus, responseHeaders)
      res.end(responseBody)
    } catch (err) {
      // Defense-in-depth for any write failure mode that *does* throw
      // synchronously (e.g. headers-already-sent) — never leave a write
      // failure completely silent.
      process.stderr.write(
        `tokentracker proxy: failed to write response to client (${(err as NodeJS.ErrnoException).code ?? 'unknown'})\n`,
      )
    }
  }

  // Permanent, full-lifetime listener — separate from the one-shot startup
  // race listener below. `once('error', reject)` is consumed (removed) the
  // moment it fires or the startup promise settles, so a post-startup
  // server-level error (e.g. EMFILE/ENFILE from accept() during a long
  // capture session) would otherwise have zero listeners and be silently
  // swallowed with no diagnostic.
  server.on('error', (err) => {
    process.stderr.write(
      `tokentracker proxy: server error (${(err as NodeJS.ErrnoException).code ?? 'unknown'})\n`,
    )
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? DEFAULT_PROXY_PORT, opts.host ?? '127.0.0.1', () => resolve())
  })

  const actualPort = (server.address() as AddressInfo).port

  // Idempotency guard (REM-FIX round 3): Node nulls the server's internal
  // handle synchronously on the FIRST server.close() call, so any later call
  // fires its own callback with ERR_SERVER_NOT_RUNNING even though the first
  // call's shutdown succeeded normally. close() is a public, directly
  // re-callable exported API, so a second/Nth call must return the SAME
  // already-settled promise and never re-invoke server.close(). `??=` reads
  // and (if needed) assigns `closePromise` synchronously in one step — JS is
  // single-threaded, so two synchronous, unawaited calls to `close()` in the
  // same tick cannot interleave between the check and the assignment; the
  // second call always sees the first call's already-assigned promise.
  let closePromise: Promise<void> | undefined

  function doClose(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // CRITICAL regression fix (round 2): round 1 called closeAllConnections()
      // unconditionally, up front — force-destroying every socket, including
      // ones genuinely in-flight and awaiting a real (slow but answering)
      // upstream response. That silently discarded real 200 OK responses
      // with zero server-side diagnostic. The fix: closeIdleConnections() is
      // safe to call immediately (touches only idle sockets); server.close()
      // then begins a graceful drain (stop accepting new connections, let
      // in-flight ones finish naturally); closeAllConnections() only
      // escalates after a bounded closeGracePeriodMs if server.close()'s own
      // callback still hasn't fired by then — so a genuinely stuck
      // connection still gets a bounded shutdown, but a request finishing
      // within the grace period is never killed on sight.
      server.closeIdleConnections()

      let settled = false
      const graceTimer = setTimeout(() => {
        if (settled) return
        server.getConnections((_err, count) => {
          // _err is always null for a non-cluster http.Server; nothing to check.
          // Diagnostic-accuracy fix (round 3): getConnections() is itself
          // asynchronous, so server.close()'s own callback below can fire and
          // flip `settled` to true WHILE this call is still pending. Without
          // this re-check, that stale callback would still print a
          // misleading "force-closing" diagnostic and call
          // closeAllConnections() after the graceful drain had already
          // resolved successfully.
          if (settled) return
          process.stderr.write(`tokentracker proxy: grace period elapsed, force-closing ${count} remaining connection(s)\n`)
          server.closeAllConnections()
        })
      }, closeGracePeriodMs)

      server.close((err) => {
        settled = true
        clearTimeout(graceTimer)
        err ? reject(err) : resolve()
      })
    })
  }

  return {
    server,
    port: actualPort,
    getCapturedRequests: () => [...captured],
    close: () => (closePromise ??= doClose()),
  }
}
