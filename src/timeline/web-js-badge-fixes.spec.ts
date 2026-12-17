// Contract spec for fetchAndRenderValidateBadge fixes in web-js.ts.
// These tests verify the JS string literal contains the required logic
// since fetchAndRenderValidateBadge is browser-side code with no DOM environment.
import { describe, it, expect } from 'vitest'
import { JS } from './web-js.js'

describe('fetchAndRenderValidateBadge – web-js string contract', () => {
  it('Fix 1 (CRITICAL): contains providerUnavailable branch rendering "? provider unavailable"', () => {
    expect(JS).toContain('data.providerUnavailable')
    expect(JS).toContain('? provider unavailable')
  })

  it('Fix 2 (HIGH): checks r.ok before calling r.json() to reject non-2xx responses', () => {
    expect(JS).toContain('if (!r.ok)')
    expect(JS).toContain("throw new Error('HTTP ' + r.status)")
  })
})

describe('fmtTokens – web-js string contract', () => {
  it('rolls a value that would round to 1000.0K over to M', () => {
    const m = JS.match(/function fmtTokens\(n\) \{[\s\S]*?\n\}/)
    expect(m).not.toBeNull()
    const fmt = new Function(m![0] + '; return fmtTokens')() as (n: number | null) => string
    expect(fmt(999_999)).toBe('1.0M')
    expect(fmt(999_949)).toBe('999.9K')
    expect(fmt(1_500)).toBe('1.5K')
  })
})
