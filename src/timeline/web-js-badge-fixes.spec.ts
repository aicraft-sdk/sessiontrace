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
