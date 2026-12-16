import { describe, it, expect } from 'vitest'
import { UI_JS } from './web-js-ui.js'
import vm from 'node:vm'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'

// M5: cache-level problems (diagnostics.general) show in the Data notes line whichever sources exist.
function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}
const ctx = vm.createContext({ escapeHtml, EXTRA_VIEWS: {}, STATE: {}, render() {}, console, localStorage: undefined, document: {}, fetch: () => Promise.reject(new Error('no fetch')) })
vm.runInContext(UI_JS + WORKLOG_JS + WORKLOG_DAY_JS, ctx)
const render = (data: unknown): string => {
  Object.assign(ctx, { __d: data })
  return vm.runInContext('renderWorklogDay(__d, {})', ctx) as string
}
const day = (diagnostics: Record<string, unknown>) => ({
  date: '2026-09-30', timeZone: 'UTC', dayStart: 0, dayEnd: 86_400_000, activeMs: 0, projects: [], hiddenCount: 0, unattributedCount: 0, generatedAt: '',
  diagnostics: { excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 }, ...diagnostics },
})

describe('Data notes: general notes', () => {
  it('shows general notes escaped, even when every source is down', () => {
    const html = render(day({
      sources: { claude: { found: false, reason: 'gone' }, cursor: { found: false, reason: 'gone' }, report: { found: false, reason: 'none' } },
      general: ['index cache could not be saved (EACCES)', '<b>x</b>'],
    }))
    expect(html).toContain('Data notes: general: index cache could not be saved (EACCES) \u00b7 general: &lt;b&gt;x&lt;/b&gt;')
    expect(html).not.toContain('<b>x</b>')
  })

  it('no general notes, no line', () => {
    const html = render(day({ sources: { claude: { found: true }, cursor: { found: true }, report: { found: true } } }))
    expect(html).not.toContain('wl-data-notes')
  })
})
