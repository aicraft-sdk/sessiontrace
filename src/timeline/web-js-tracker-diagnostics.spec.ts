// Content-assertion spec for the Cursor diagnostic banner in web-js-tracker.ts.
// Since renderTracker is browser-side code embedded in a string literal, these
// tests verify the JS and CSS strings contain the required diagnostic constructs.
import { describe, it, expect } from 'vitest'
import { TRACKER_JS } from './web-js-tracker.js'
import { CSS } from './web-css.js'

describe('Cursor diagnostic banner – web-js-tracker.ts string contract', () => {
  it('defines renderCursorDiagnosticBanner helper function', () => {
    expect(TRACKER_JS).toContain('renderCursorDiagnosticBanner')
  })

  it('checks providerDiagnostics.reason and skips banner when reason is ok', () => {
    expect(TRACKER_JS).toContain("diag.reason === 'ok'")
  })

  it('renders diagnostic-banner div with the diagnostic message', () => {
    expect(TRACKER_JS).toContain('diagnostic-banner')
    expect(TRACKER_JS).toContain('Cursor provider issue')
  })

  it('includes CTA link to #/setup for sqlite-unavailable and db-missing reasons', () => {
    expect(TRACKER_JS).toContain("diag.reason === 'sqlite-unavailable'")
    expect(TRACKER_JS).toContain('#/setup')
  })

  it('prepends diagBanner to tracker output when provider is cursor', () => {
    expect(TRACKER_JS).toContain("STATE.provider === 'cursor'")
    expect(TRACKER_JS).toContain('diagBanner')
  })
})

describe('Cursor diagnostic banner – web-css.ts string contract', () => {
  it('defines .diagnostic-banner CSS class', () => {
    expect(CSS).toContain('.diagnostic-banner')
  })

  it('applies amber background for the banner', () => {
    // Amber dark background colour for the warning banner
    expect(CSS).toContain('#78350f')
  })

  it('applies readable light text colour', () => {
    expect(CSS).toContain('#fef3c7')
  })
})
