import { describe, expect, it } from 'vitest'

import {
  sanitizeForwardHeaders,
  SECURITY_RESPONSE_HEADERS,
  HOP_BY_HOP_HEADERS,
} from './security.js'

describe('sanitizeForwardHeaders — header-injection guard', () => {
  it('strips CR/LF from header values so a client cannot smuggle extra headers into the upstream request', () => {
    const incoming: Record<string, string | string[] | undefined> = {
      'x-custom': 'value\r\nX-Evil-Injected: yes',
    }
    const result = sanitizeForwardHeaders(incoming)
    expect(result['x-custom']).toBe('valueX-Evil-Injected: yes')
    expect(result['x-custom']).not.toMatch(/[\r\n]/)
  })

  it('drops hop-by-hop headers entirely rather than forwarding them upstream', () => {
    const incoming: Record<string, string | string[] | undefined> = {
      connection: 'keep-alive',
      'transfer-encoding': 'chunked',
      host: 'localhost:7979',
      'x-api-key': 'sk-ant-real-key',
    }
    const result = sanitizeForwardHeaders(incoming)
    for (const hopByHop of HOP_BY_HOP_HEADERS) {
      expect(result[hopByHop]).toBeUndefined()
    }
    // Non-hop-by-hop headers (including secrets like the API key) pass through
    // unchanged — the proxy's job is to forward auth, not strip it.
    expect(result['x-api-key']).toBe('sk-ant-real-key')
  })

  it('collapses array-valued headers to their first entry (Node http can hand back arrays for repeated headers)', () => {
    const incoming: Record<string, string | string[] | undefined> = {
      'x-multi': ['first', 'second'],
    }
    const result = sanitizeForwardHeaders(incoming)
    expect(result['x-multi']).toBe('first')
  })

  it('drops undefined header values instead of forwarding the literal string "undefined"', () => {
    const incoming: Record<string, string | string[] | undefined> = {
      'x-missing': undefined,
      'x-present': 'ok',
    }
    const result = sanitizeForwardHeaders(incoming)
    expect(result['x-missing']).toBeUndefined()
    expect(result['x-present']).toBe('ok')
  })
})

describe('SECURITY_RESPONSE_HEADERS', () => {
  it('includes the standard hardening headers for every response the proxy returns', () => {
    expect(SECURITY_RESPONSE_HEADERS['x-content-type-options']).toBe('nosniff')
    expect(SECURITY_RESPONSE_HEADERS['x-frame-options']).toBe('DENY')
    expect(SECURITY_RESPONSE_HEADERS['cache-control']).toBe('no-store')
  })
})
