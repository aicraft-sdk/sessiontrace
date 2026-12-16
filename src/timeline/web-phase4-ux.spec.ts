// Phase 4 UX polish — content-assertion specs
// Tests verify that browser JS/CSS string literals contain required constructs.
// All browser-side code is string-literal JS; the only valid TDD approach is
// asserting .toContain() on the exported string, as there is no jsdom env.
import { describe, it, expect } from 'vitest'
import { JS } from './web-js.js'
import { TRACKER_JS } from './web-js-tracker.js'
import { CSS } from './web-css.js'

// ---------------------------------------------------------------------------
// Change A — Loading overlay
// ---------------------------------------------------------------------------
describe('Change A – loading overlay (web-js.ts + web-css.ts)', () => {
  it('STATE contains loading flag', () => {
    expect(JS).toContain('loading:')
  })

  it('STATE contains loadingMsg field', () => {
    expect(JS).toContain('loadingMsg:')
  })

  it('loadAndRender sets STATE.loading = true before await', () => {
    expect(JS).toContain('STATE.loading = true')
  })

  it('loadAndRender clears STATE.loading in finally block', () => {
    expect(JS).toContain('STATE.loading = false')
  })

  it('render() renders loading-overlay when STATE.loading is true', () => {
    expect(JS).toContain('loading-overlay')
    expect(JS).toContain('STATE.loading')
  })

  it('loading-overlay CSS class is defined in web-css.ts', () => {
    expect(CSS).toContain('.loading-overlay')
  })

  it('tt-spin keyframe animation is defined in web-css.ts', () => {
    expect(CSS).toContain('@keyframes tt-spin')
  })

  it('loading-overlay has position fixed and high z-index', () => {
    expect(CSS).toContain('position: fixed')
    expect(CSS).toContain('z-index: 999')
  })
})

// ---------------------------------------------------------------------------
// Change B — Responsive daily bars
// ---------------------------------------------------------------------------
describe('Change B – responsive daily bars (web-js-tracker.ts + web-css.ts)', () => {
  it('renderDaily uses class="daily-bars" instead of inline height:80px', () => {
    expect(TRACKER_JS).toContain('class="daily-bars"')
  })

  it('renderDaily bars use percentage height instead of pixel height', () => {
    // Should use percentage-based height
    expect(TRACKER_JS).toMatch(/height:.*%/)
  })

  it('renderDaily bars include class="bar"', () => {
    // The bar divs should have class="bar" applied
    expect(TRACKER_JS).toContain('class="bar"')
  })

  it('.daily-bars CSS class is defined in web-css.ts', () => {
    expect(CSS).toContain('.daily-bars')
  })

  it('.daily-bars uses clamp for responsive height', () => {
    expect(CSS).toContain('clamp(')
  })
})

// ---------------------------------------------------------------------------
// Change C — Anomaly info icon + legend popover
// ---------------------------------------------------------------------------
describe('Change C – anomaly info icon and legend popover (web-js-timeline-controls.ts)', () => {
  it('anomaly-info-btn class is present in controls JS', () => {
    // The TIMELINE_CONTROLS_JS string is part of the concatenated JS
    expect(JS).toContain('anomaly-info-btn')
  })

  it('ⓘ info button textContent is present', () => {
    expect(JS).toContain('ⓘ') // ⓘ unicode
  })

  it('aria-label What are anomalies is present', () => {
    expect(JS).toContain('What are anomalies')
  })

  it('toggleAnomalyLegend function is present', () => {
    expect(JS).toContain('toggleAnomalyLegend')
  })

  it('anomaly-legend-popover CSS class is defined in web-css.ts', () => {
    expect(CSS).toContain('.anomaly-legend-popover')
  })

  it('anomaly-info-btn CSS class is defined in web-css.ts', () => {
    expect(CSS).toContain('.anomaly-info-btn')
  })
})

// ---------------------------------------------------------------------------
// Change D — Diagnostic cost messages (cost-attribution.ts)
// ---------------------------------------------------------------------------
describe('Change D – diagnostic cost messages (cost-attribution.ts browser JS)', () => {
  it('renderCostPanel handles no-events reason', () => {
    expect(JS).toContain("'no-events'")
  })

  it('renderCostPanel handles no-token-data reason', () => {
    expect(JS).toContain("'no-token-data'")
  })

  it('renderCostPanel handles unknown-model reason', () => {
    expect(JS).toContain("'unknown-model'")
  })

  it('renderCostPanel shows hooks setup message for no-events without hooks', () => {
    expect(JS).toContain('Install hooks')
  })

  // Reindex rebuilds the index from transcripts, whose events carry no token usage: it never fixes missing step costs,
  // so the panel explains what is missing and points to the tracker's session total instead.
  it('renderCostPanel explains no-token-data without suggesting a reindex', () => {
    expect(JS).toContain('No per-step cost')
    expect(JS).not.toContain('tokentracker reindex')
  })

  it('renderCostPanel heads the list with the session total', () => {
    expect(JS).toContain('Session total')
    expect(JS).toContain('cost-panel-total')
  })
})
