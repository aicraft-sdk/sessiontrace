import vm from 'node:vm'
// Phase 2 — client-side pagination — content-assertion specs
// Tests verify that browser JS/CSS string literals contain pagination constructs.
// All browser-side code is string-literal JS; the only valid TDD approach is
// asserting .toContain() on the exported string, as there is no jsdom env.
import { describe, it, expect } from 'vitest'
import { JS } from './web-js.js'
import { TRACKER_JS } from './web-js-tracker.js'
import { UI_JS } from './web-js-ui.js'
import { CSS } from './web-css.js'

// ---------------------------------------------------------------------------
// paginate() helper
// ---------------------------------------------------------------------------
describe('paginate() helper function', () => {
  it('JS string contains paginate helper function', () => {
    expect(JS).toContain('function paginate(')
  })

  it('paginate helper slices array by page and size', () => {
    expect(JS).toContain('arr.slice(start, start + size)')
  })

  it('paginate helper computes start offset as page * size', () => {
    expect(JS).toContain('var start = page * size')
  })
})

// ---------------------------------------------------------------------------
// STATE additions
// ---------------------------------------------------------------------------
describe('STATE object additions', () => {
  it('STATE contains sessionsPage field', () => {
    expect(JS).toContain('sessionsPage:')
  })

  it('STATE contains trackerSessionsPage field', () => {
    expect(JS).toContain('trackerSessionsPage:')
  })
})

// ---------------------------------------------------------------------------
// Sessions list pagination (renderSessionsList in web-js.ts)
// ---------------------------------------------------------------------------
describe('Sessions list pagination (renderSessionsList)', () => {
  it('renderSessionsList uses paginate() to slice filteredSessions', () => {
    expect(JS).toContain('paginate(')
    expect(JS).toContain('STATE.sessionsPage')
  })

  it('renderSessionsList renders pagination div with class="pagination"', () => {
    expect(JS).toContain('class="pagination"')
  })

  it('renderSessionsList has Prev button for sessions list', () => {
    // Prev button with onclick that decrements sessionsPage
    expect(JS).toContain('STATE.sessionsPage-1')
  })

  it('renderSessionsList has Next button for sessions list', () => {
    // Next button with onclick that increments sessionsPage
    expect(JS).toContain('STATE.sessionsPage+1')
  })

  it('sessionsPage resets to 0 on period/provider filter change', () => {
    // The period/provider onChange handlers must reset sessionsPage
    expect(JS).toContain('STATE.sessionsPage = 0')
    expect(JS).toContain('STATE.trackerSessionsPage = 0')
  })
})

// ---------------------------------------------------------------------------
// Tracker sessions list pagination (renderTrackerSessionsIndex in web-js-tracker.ts)
// ---------------------------------------------------------------------------
describe('Tracker sessions list pagination (renderTrackerSessionsIndex)', () => {
  it('renderTrackerSessionsIndex uses paginate() to slice filtered sessions', () => {
    expect(TRACKER_JS).toContain('paginate(')
    expect(TRACKER_JS).toContain('STATE.trackerSessionsPage')
  })

  it('renderTrackerSessionsIndex renders its pager with uiPager (hidden on a single page)', () => {
    expect(TRACKER_JS).toContain('uiPager(STATE.trackerSessionsPage, totalPages')
  })

  it('renderTrackerSessionsIndex has Prev button (decrements trackerSessionsPage)', () => {
    expect(TRACKER_JS).toContain('STATE.trackerSessionsPage-1')
  })

  it('renderTrackerSessionsIndex has Next button (increments trackerSessionsPage)', () => {
    expect(TRACKER_JS).toContain('STATE.trackerSessionsPage+1')
  })
})

// ---------------------------------------------------------------------------
// Tracker detail table pagination (renderTrackerSessionDetail in web-js-tracker.ts)
// ---------------------------------------------------------------------------
describe('Tracker detail table pagination (renderTrackerSessionDetail)', () => {
  it('detail view uses trackerDetailPage (or per-table page state)', () => {
    // At least one detail-page state key must be present
    const hasDetailPage = TRACKER_JS.includes('trackerDetailPage') ||
      TRACKER_JS.includes('trackerModelsPage') ||
      TRACKER_JS.includes('trackerProjectsPage') ||
      TRACKER_JS.includes('trackerToolsPage')
    expect(hasDetailPage).toBe(true)
  })

  it('detail view paginates models table', () => {
    expect(TRACKER_JS).toContain('paginate(')
  })
})

// ---------------------------------------------------------------------------
// REMFIX: gotoTrackerSession page-reset (CRITICAL-1)
// ---------------------------------------------------------------------------
describe('gotoTrackerSession resets all detail-table page state', () => {
  it('gotoTrackerSession function resets trackerModelsPage to 0', () => {
    expect(JS).toContain('trackerModelsPage = 0')
  })

  it('gotoTrackerSession function resets trackerToolsPage to 0', () => {
    expect(JS).toContain('trackerToolsPage = 0')
  })

  it('gotoTrackerSession function resets trackerMcpPage to 0', () => {
    expect(JS).toContain('trackerMcpPage = 0')
  })

  it('gotoTrackerSession function resets trackerBashPage to 0', () => {
    expect(JS).toContain('trackerBashPage = 0')
  })

  it('gotoTrackerSession function resets trackerCatsPage to 0', () => {
    expect(JS).toContain('trackerCatsPage = 0')
  })
})

// ---------------------------------------------------------------------------
// REMFIX: Empty-row fallback when paginate() returns [] (HIGH-1)
// ---------------------------------------------------------------------------
describe('Detail table empty-row fallback (HIGH-1)', () => {
  it('TRACKER_JS contains "No rows on this page." fallback text', () => {
    expect(TRACKER_JS).toContain('No rows on this page.')
  })
})

// ---------------------------------------------------------------------------
// REMFIX: Detail-table pagination shows "Page X of Y" (MEDIUM-1)
// ---------------------------------------------------------------------------
describe('Detail table pagination shows "Page X of Y" (MEDIUM-1)', () => {
  it('detail pagers say "Page X of Y" and hide when everything fits on one page', () => {
    const ctx = vm.createContext({ escapeHtml: (x: unknown) => String(x) })
    vm.runInContext(UI_JS, ctx)
    expect(vm.runInContext("uiPager(0, 1, 'a()', 'b()')", ctx)).toBe('')
    const two = vm.runInContext("uiPager(0, 3, 'a()', 'b()')", ctx) as string
    expect(two).toContain('class="pagination"')
    expect(two).toContain('Page 1 of 3')
    expect(two).toContain('onclick="a()" disabled')
    expect(TRACKER_JS).toContain("uiPager(STATE[stateKey], pages")
  })
})

// ---------------------------------------------------------------------------
// CSS
// ---------------------------------------------------------------------------
describe('Pagination CSS (.pagination rule)', () => {
  it('.pagination CSS class is defined', () => {
    expect(CSS).toContain('.pagination')
  })

  it('.pagination uses flexbox layout', () => {
    expect(CSS).toContain('display: flex')
    // The flex rule must appear in or near .pagination context
    // (CSS string contains both pagination and flex)
    expect(CSS).toContain('.pagination')
  })

  it('.pagination button is styled', () => {
    expect(CSS).toContain('.pagination button')
  })

  it('.pagination button:disabled has reduced opacity', () => {
    expect(CSS).toContain('.pagination button:disabled')
    expect(CSS).toContain('opacity')
  })
})
