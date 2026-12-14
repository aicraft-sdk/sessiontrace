// ---------------------------------------------------------------------------
// OX server-hardening helpers for the local proxy server (server.ts).
// Pure functions — no I/O — so the header-injection guard and response
// header set are directly unit-testable without spinning up a real socket.
// ---------------------------------------------------------------------------

/**
 * Headers Node's own http/fetch layer manages for us (connection lifecycle,
 * chunked-transfer framing, or that would let the client override the proxy's
 * own routing decisions). Never forwarded to the upstream API.
 */
export const HOP_BY_HOP_HEADERS: readonly string[] = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]

const HOP_BY_HOP_SET = new Set(HOP_BY_HOP_HEADERS)

// CR/LF anywhere in a header value is a request-smuggling / header-injection
// attempt (the client trying to terminate our header line early and add its
// own). Strip rather than reject — keeps the guard fail-closed without
// turning a stray newline into a full request failure.
function stripCrlf(value: string): string {
  return value.replace(/[\r\n]+/g, '')
}

/**
 * Sanitize an incoming request's headers before forwarding them to the
 * upstream Anthropic API: drop hop-by-hop headers, collapse array values to
 * their first entry, drop undefined values, and strip CR/LF from every
 * remaining value.
 */
export function sanitizeForwardHeaders(
  incoming: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(incoming)) {
    const lowerKey = key.toLowerCase()
    if (HOP_BY_HOP_SET.has(lowerKey)) continue
    if (value === undefined) continue
    const single = Array.isArray(value) ? value[0] : value
    if (single === undefined) continue
    out[lowerKey] = stripCrlf(single)
  }
  return out
}

/** Applied to every response the proxy server returns, success or error. */
export const SECURITY_RESPONSE_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
}
