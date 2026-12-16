// The Settings tab's Model prices card: where prices come from, the opt-in daily download and Refresh now.
import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { SETTINGS_JS } from './web-js-settings.js'

function card(pricing: unknown, extra: Record<string, unknown> = {}): string {
  const ctx: Record<string, unknown> = {
    document: { documentElement: { hasAttribute: () => false }, getElementById: () => null, addEventListener: () => {} },
    window: { addEventListener: () => {} },
    EXTRA_VIEWS: {},
    escapeHtml: (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string),
  }
  vm.createContext(ctx)
  vm.runInContext(SETTINGS_JS + '\nST.pricing = ' + JSON.stringify(pricing) + '; Object.assign(ST, ' + JSON.stringify(extra) + '); this.__html = stRenderPricing()', ctx)
  return ctx['__html'] as string
}

describe('Model prices card', () => {
  it('says the bundled list is in use, offline, and the download is off', () => {
    const html = card({ source: 'bundled', asOf: '2026-12-16T09:50:00.000Z', models: 7589, refresh: { enabled: false, setBy: null } })
    expect(html).toContain('7589 models')
    expect(html).toContain('Bundled with this version, prices as of 2026-12-16.')
    expect(html).toContain('Off by default.')
    expect(html).not.toContain('id="st-pricing" checked')
    expect(html).toContain('stRefreshPricing()')
  })

  it('shows a download, and a setting the env var locks', () => {
    const html = card({ source: 'downloaded', asOf: '2026-12-17T08:00:00.000Z', models: 10, refresh: { enabled: true, setBy: 'env' } }, { pricingErr: 'could not <download>' })
    expect(html).toContain('Downloaded from LiteLLM on 2026-12-17.')
    expect(html).toMatch(/id="st-pricing" checked disabled/)
    expect(html).toContain('SESSIONTRACE_PRICING_REFRESH')
    expect(html).toContain('could not &lt;download&gt;')
  })

  it('renders nothing before the status arrives', () => {
    expect(card(null)).toBe('')
  })
})
