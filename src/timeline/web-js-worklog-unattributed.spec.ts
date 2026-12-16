import { describe, it, expect } from 'vitest'
import { UI_JS } from './web-js-ui.js'
import vm from 'node:vm'
import { JS } from './web-js.js'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'

// M7: unattributed chats (Cursor chats without a project) are a separate count with a
// toggle in the Today view; the toggle drives the includeUnattributed day.json param.

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

const day = (over: Record<string, unknown> = {}) => ({
  date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: 0, dayEnd: 86_400_000, activeMs: 0, projects: [], hiddenCount: 0, unattributedCount: 0, generatedAt: '',
  diagnostics: { sources: { claude: { found: true }, cursor: { found: true }, report: { found: false, reason: 'none' } }, excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 } },
  ...over,
})

describe('renderWorklogDay: unattributed toggle', () => {
  const ctx = vm.createContext({ escapeHtml, EXTRA_VIEWS: {}, STATE: {}, render() {}, console, localStorage: undefined, document: {}, fetch: () => Promise.reject(new Error('no fetch')) })
  vm.runInContext(UI_JS + WORKLOG_JS + WORKLOG_DAY_JS, ctx)
  const render = (data: unknown, opts?: unknown): string => {
    Object.assign(ctx, { __d: data, __o: opts })
    return vm.runInContext('renderWorklogDay(__d, __o)', ctx) as string
  }
  const withProject = { projects: [{ project: { key: 'k', name: 'n', path: '/p' }, activeMs: 60_000, sessions: [{ projectKey: 'k', start: 0, end: 60_000, points: 1 }], tasks: [], recap: { status: 'none' } }] }

  it('offers a checkbox with the count when there are unattributed chats (empty and non-empty day)', () => {
    for (const html of [render(day({ unattributedCount: 3 })), render(day({ ...withProject, unattributedCount: 3 }))]) {
      expect(html).toContain('type="checkbox"')
      expect(html).toContain('worklogToggleUnattributed(this.checked)')
      expect(html).toContain('3 unattributed chats')
      expect(html).not.toContain(' checked')
    }
  })

  it('is checked while the unattributed chats are shown, singular for one, absent for none', () => {
    expect(render(day({ unattributedCount: 1 }), { includeUnattributed: true })).toMatch(/type="checkbox"[^>]* checked/)
    expect(render(day({ unattributedCount: 1 }))).toContain('1 unattributed chat')
    expect(render(day({ unattributedCount: 1 }))).not.toContain('1 unattributed chats')
    expect(render(day())).not.toContain('checkbox')
    expect(render(day({ unattributedCount: 0 }), { includeUnattributed: true })).not.toContain('checkbox')
  })

  it('never trusts the count as markup', () => {
    const html = render(day({ unattributedCount: '<img src=x onerror=alert(1)>' }))
    expect(html).not.toContain('<img')
    expect(html).not.toContain('checkbox') // not a number: treated as none
  })

  it('the hidden note counts hidden projects only', () => {
    const html = render(day({ ...withProject, hiddenCount: 2, unattributedCount: 1 }))
    expect(html).toContain('2 projects hidden')
  })
})

describe('Today view toggle drives the includeUnattributed param', () => {
  function boot(stored: Record<string, string> = {}, failWrites = false) {
    const calls: string[] = []
    const el = () => ({ innerHTML: '', textContent: '', disabled: false, value: '', dataset: {}, style: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], remove() {} })
    const els = new Map<string, ReturnType<typeof el>>()
    const sandbox: Record<string, unknown> = {
      location: { hash: '#/worklog' },
      document: { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, getElementById: (id: string) => { let e = els.get(id); if (!e) { e = el(); els.set(id, e) } return e }, createElement: el, body: { appendChild() {} } },
      window: { addEventListener() {} },
      fetch: async (url: string) => { calls.push(url); return { ok: true, json: async () => day({ unattributedCount: 2 }) } },
      setTimeout: () => 0, clearTimeout() {}, console: { ...console, error() {}, warn() {} },
      URLSearchParams, encodeURIComponent, decodeURIComponent,
      localStorage: { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => { if (failWrites) throw new Error('QuotaExceededError'); stored[k] = v } },
    }
    const ctx = vm.createContext(sandbox)
    vm.runInContext(JS, ctx)
    vm.runInContext('readHash()', ctx)
    return { calls, stored, ctx, load: () => vm.runInContext('loadAndRender()', ctx) as Promise<void> }
  }
  const dayCalls = (calls: string[]) => calls.filter((u) => u.includes('/api/worklog/day.json'))

  it('is off by default, turns the param on and off, and remembers the choice', async () => {
    const b = boot()
    await b.load()
    expect(dayCalls(b.calls).at(-1)).not.toContain('includeUnattributed')
    await (vm.runInContext('worklogToggleUnattributed(true)', b.ctx) as Promise<void>)
    expect(dayCalls(b.calls).at(-1)).toContain('&includeUnattributed=1')
    expect(b.stored['tt.worklog.unattributed']).toBe('1')
    await (vm.runInContext('worklogToggleUnattributed(false)', b.ctx) as Promise<void>)
    expect(dayCalls(b.calls).at(-1)).not.toContain('includeUnattributed')
    expect(b.stored['tt.worklog.unattributed']).toBe('0')
  })

  it('says so when the choice cannot be remembered (storage write fails), and not otherwise', async () => {
    const bad = boot({}, true)
    await bad.load()
    expect(vm.runInContext('wlBody()', bad.ctx) as string).not.toContain('preference not saved')
    await (vm.runInContext('worklogToggleUnattributed(true)', bad.ctx) as Promise<void>)
    const html = vm.runInContext('wlBody()', bad.ctx) as string
    expect(html).toContain('<span class="wl-pref-hint">preference not saved</span>')
    expect(dayCalls(bad.calls).at(-1)).toContain('&includeUnattributed=1') // the choice still applies for this page
    const good = boot()
    await good.load()
    await (vm.runInContext('worklogToggleUnattributed(true)', good.ctx) as Promise<void>)
    expect(vm.runInContext('wlBody()', good.ctx) as string).not.toContain('preference not saved')
  })

  it('uses one key constant for the stored flag read and write', () => {
    expect(WORKLOG_JS.match(/tt\.worklog\.unattributed/g)).toHaveLength(1)
  })

  it('starts on when the remembered choice says so', async () => {
    const b = boot({ 'tt.worklog.unattributed': '1' })
    await b.load()
    expect(dayCalls(b.calls).at(-1)).toContain('&includeUnattributed=1')
  })
})
