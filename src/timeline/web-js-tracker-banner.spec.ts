import { describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { TRACKER_JS } from './web-js-tracker.js'
import { UI_JS } from './web-js-ui.js'
import { escapeHtml } from '../__fixtures__/craftflow-web/render-kit.js'

// The Cursor diagnostic banner, executed (not string-matched) in a vm with the shell globals stubbed. It must show
// under EVERY provider filter, not only the Cursor one: the all filter is what the page opens with.

function boot(provider: string) {
  const ctx = vm.createContext({
    escapeHtml,
    STATE: { provider, period: 'week' },
    TRACKER_DATA: null as unknown,
    trackerQuery: () => '',
  })
  vm.runInContext(UI_JS + TRACKER_JS, ctx)
  return {
    banner: (diag: unknown): string => { (ctx as Record<string, unknown>)['__d'] = diag; return vm.runInContext('renderCursorDiagnosticBanner(__d)', ctx) as string },
    page: (data: unknown): string => { (ctx as Record<string, unknown>)['TRACKER_DATA'] = data; return vm.runInContext('renderTracker()', ctx) as string },
  }
}

const EMPTY = (providerDiagnostics?: unknown) => ({ period: 'Last 7 Days', overview: {}, projects: [], ...(providerDiagnostics ? { providerDiagnostics } : {}) })

describe('Cursor banner', () => {
  const cases: Array<[string, string, string]> = [
    ['parse-failed', 'Cursor worker exited with code 3', 'Cursor provider issue'],
    ['busy', 'the Cursor database is locked (in use by Cursor)', 'Cursor provider issue'],
    ['cannot-open', 'cannot open the Cursor database', 'Cursor provider issue'],
    ['schema-mismatch', 'Cursor storage format not recognized', 'Cursor provider issue'],
    ['loading', 'Cursor data is still loading in the background', 'Cursor is loading'],
  ]
  for (const [reason, message, heading] of cases) {
    it(`${reason}: a one-line banner under the all filter, and under the cursor filter`, () => {
      for (const provider of ['all', 'cursor', 'claude']) {
        const html = boot(provider).page(EMPTY({ reason, message }))
        expect(html, provider).toContain('<div class="diagnostic-banner">')
        expect(html).toContain('<strong>' + heading + '</strong>')
        expect(html).toContain(message)
      }
    })
  }

  it('shows nothing for ok or for no diagnostics', () => {
    const b = boot('all')
    expect(b.banner({ reason: 'ok', dbPath: '/x' })).toBe('')
    expect(b.banner(undefined)).toBe('')
    expect(b.page(EMPTY())).not.toContain('diagnostic-banner')
  })

  it('escapes the message and never emits markup from it', () => {
    const evil = '<img src=x onerror=alert(1)> & "q" \'s\''
    const html = boot('all').banner({ reason: 'parse-failed', message: evil })
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot; &#39;s&#39;')
  })

  it('keeps the setup link only for sqlite-unavailable and db-missing', () => {
    const b = boot('cursor')
    expect(b.banner({ reason: 'db-missing', message: 'x' })).toContain('#/setup')
    expect(b.banner({ reason: 'parse-failed', message: 'x' })).not.toContain('#/setup')
  })
})
