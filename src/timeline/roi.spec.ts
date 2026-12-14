/**
 * Tests for TIMELINE_ROI_JS browser IIFE string (M3b + L1 remfixes).
 *
 * These tests inspect the generated IIFE string directly — no DOM required.
 * They verify structural properties of the embedded browser code.
 */
import { describe, it, expect } from 'vitest'
import { TIMELINE_ROI_JS } from './web-js-timeline-roi.js'

describe('TIMELINE_ROI_JS string (M3b + L1)', () => {
  // -------------------------------------------------------------------------
  // Test M3b: applyRoiOverlay querySelector is wrapped in try/catch
  // A malformed taskNodeId would throw SyntaxError and abort the forEach loop.
  // The fix wraps the selector in try/catch and continues to next row on error.
  // -------------------------------------------------------------------------
  it('M3b: querySelector in applyRoiOverlay is wrapped in try/catch', () => {
    // The IIFE must contain a try/catch pattern around the querySelector call
    // so a malformed taskNodeId does not abort the forEach loop.
    expect(TIMELINE_ROI_JS).toContain('try {')
    expect(TIMELINE_ROI_JS).toContain('} catch')
    // The try block must wrap the querySelector call, not something else
    // Verify the pattern: try { ... querySelector ... } catch
    const tryIdx = TIMELINE_ROI_JS.indexOf('try {')
    const catchIdx = TIMELINE_ROI_JS.indexOf('} catch', tryIdx)
    const querySelectorIdx = TIMELINE_ROI_JS.indexOf("document.querySelector('g.gnode")
    expect(tryIdx).toBeGreaterThan(-1)
    expect(catchIdx).toBeGreaterThan(tryIdx)
    expect(querySelectorIdx).toBeGreaterThan(tryIdx)
    expect(querySelectorIdx).toBeLessThan(catchIdx)
  })

  // -------------------------------------------------------------------------
  // Test L1: loadRoiData catch handler uses console.error, not console.warn
  // -------------------------------------------------------------------------
  it('L1: loadRoiData .catch handler uses console.error, not console.warn', () => {
    expect(TIMELINE_ROI_JS).toContain("console.error('[roi] failed to load:'")
    expect(TIMELINE_ROI_JS).not.toContain("console.warn('[roi] failed to load:'")
  })
})
