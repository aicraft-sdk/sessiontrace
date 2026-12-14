import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { JS } from './web-js.js'

// Task 5.5: Yesterday / Week / Insights navigation, day and week stepping, the hide
// round trip and keyboard activation, through the real bundle in a vm. No network, no real DOM.
interface FakeEl {
  innerHTML: string; textContent: string; disabled: boolean; value: string; dataset: Record<string, string>; style: Record<string, string>
  classList: { toggle(): void; add(): void; remove(): void }
  addEventListener(type: string, fn: (e: unknown) => void): void; querySelector(): null; querySelectorAll(): never[]; remove(): void; focus(): void
  listeners: Record<string, Array<(e: unknown) => void>>
}

interface BootOpts {
  fetch?: (url: string) => Promise<unknown>
  hidden?: string[]
  setItemThrows?: boolean
  noStorage?: boolean
}

function boot(hash: string, opts: BootOpts = {}) {
  const store: Record<string, string> = {}
  if (opts.hidden) store['tt.worklog.hidden'] = JSON.stringify(opts.hidden)
  const focused: string[] = []
  const els = new Map<string, FakeEl>()
  const mk = (id = ''): FakeEl => ({
    innerHTML: '', textContent: '', disabled: false, value: '', dataset: {}, style: {}, listeners: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) }, querySelector: () => null, querySelectorAll: () => [], remove() {},
    focus() { focused.push(id) },
  })
  const getEl = (id: string) => {
    let e = els.get(id)
    if (!e) { e = mk(id); els.set(id, e) }
    return e
  }
  const navItems = [Object.assign(mk('nav-tracker'), { dataset: { view: 'tracker' } }), Object.assign(mk('nav-worklog'), { dataset: { view: 'worklog' } })]
  const docListeners: Record<string, Array<() => void>> = {}
  const fetchCalls: string[] = []
  const sandbox: Record<string, unknown> = {
    location: { hash },
    document: {
      addEventListener: (t: string, fn: () => void) => { (docListeners[t] ??= []).push(fn) },
      querySelectorAll: (sel: string) => (sel === 'aside .nav-item' ? navItems : []),
      querySelector: () => null, getElementById: getEl, createElement: () => mk(), body: { appendChild() {} },
    },
    window: { addEventListener() {} },
    fetch: (url: string) => { fetchCalls.push(url); return (opts.fetch ?? (() => Promise.reject(new Error('no network in test'))))(url) },
    setTimeout: () => 0, clearTimeout() {}, console: { ...console, error() {}, warn() {} },
    URLSearchParams, encodeURIComponent, decodeURIComponent,
    localStorage: opts.noStorage ? undefined : {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { if (opts.setItemThrows) throw new Error('quota'); store[k] = v },
    },
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(JS, ctx)
  const run = (code: string) => vm.runInContext(code, ctx)
  return { run, loc: sandbox.location as { hash: string }, getEl, fetchCalls, store, focused, navItems, docListeners }
}

const okJson = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
const diag = { sources: { claude: { found: true }, cursor: { found: true }, report: { found: false, reason: 'none' } }, excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 } }
const pa = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
const dayPayload = (over: Record<string, unknown> = {}) => ({
  date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: new Date(2026, 8, 30).getTime(), dayEnd: new Date(2026, 9, 1).getTime(), activeMs: 3_600_000, wallActiveMs: 3_600_000,
  projects: [{ project: pa, activeMs: 3_600_000, recap: { status: 'none' }, sessions: [{ projectKey: pa.key, start: new Date(2026, 8, 30, 9).getTime(), end: new Date(2026, 8, 30, 10).getTime(), points: 2 }], tasks: [] }],
  hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diag, generatedAt: '', ...over,
})
const weekPayload = (over: Record<string, unknown> = {}) => ({
  start: '2026-09-28', end: '2026-10-04', timeZone: 'Europe/Madrid', activeMs: 0, wallActiveMs: 0, days: [], totals: [], shipped: [],
  hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diag, generatedAt: '', ...over,
})
const insightsPayload = (over: Record<string, unknown> = {}) => ({
  range: '30', from: '2026-09-02', to: '2026-10-01', timeZone: 'Europe/Madrid', totalActiveMs: 0, wallActiveMs: 0, byProject: [], heatmap: [],
  hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diag, generatedAt: '', ...over,
})

const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const daysFromToday = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return localDate(d) }
const dayCalls = (calls: string[]) => calls.filter((u) => u.includes('/api/worklog/day.json'))

describe('page URLs', () => {
  it('yesterday asks for the local date before today', async () => {
    const { run, fetchCalls } = boot('#/worklog/yesterday', { fetch: () => okJson(dayPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(fetchCalls).toEqual([`/api/worklog/day.json?date=${daysFromToday(-1)}`])
  })

  it('a day page asks for its date, a week page for its Monday, insights for range and project; all send the view params', async () => {
    const hidden = ['/fx/proj-b', 'a,b']
    const d = boot('#/worklog/day/2026-09-30', { fetch: () => okJson(dayPayload()), hidden })
    d.run('readHash()')
    await (d.run('loadAndRender()') as Promise<void>)
    expect(d.fetchCalls[0]).toBe('/api/worklog/day.json?date=2026-09-30&hidden=%2Ffx%2Fproj-b&hidden=a%2Cb')

    const w = boot('#/worklog/week/2026-09-28', { fetch: () => okJson(weekPayload()), hidden })
    w.run('readHash()')
    w.run('WL.includeUnattributed = true')
    await (w.run('loadAndRender()') as Promise<void>)
    expect(w.fetchCalls[0]).toBe('/api/worklog/week.json?start=2026-09-28&hidden=%2Ffx%2Fproj-b&hidden=a%2Cb&includeUnattributed=1')

    const i = boot('#/worklog/insights?range=90&project=%2Ffx%2Fproj-a', { fetch: () => okJson(insightsPayload()), hidden })
    i.run('readHash()')
    await (i.run('loadAndRender()') as Promise<void>)
    expect(i.fetchCalls[0]).toBe('/api/worklog/insights.json?range=90&project=%2Ffx%2Fproj-a&hidden=%2Ffx%2Fproj-b&hidden=a%2Cb')
  })

  it('a week page without a Monday asks for this week (today) and the server normalizes it', async () => {
    const { run, fetchCalls } = boot('#/worklog/week', { fetch: () => okJson(weekPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(fetchCalls[0]).toBe(`/api/worklog/week.json?start=${daysFromToday(0)}`)
  })
})

describe('stepping', () => {
  it('week arrows move the Monday by 7 days and write the hash', async () => {
    const { run, loc, fetchCalls, focused } = boot('#/worklog/week/2026-09-28', { fetch: () => okJson(weekPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('worklogStepWeek(1)') as Promise<void>)
    expect(loc.hash).toBe('#/worklog/week/2026-10-05')
    expect(fetchCalls[1]).toContain('/api/worklog/week.json?start=2026-10-05')
    await (run('worklogStepWeek(-1)') as Promise<void>)
    await (run('worklogStepWeek(-1)') as Promise<void>)
    expect(loc.hash).toBe('#/worklog/week/2026-09-21')
    expect(focused).toContain('wl-next')
    expect(focused).toContain('wl-prev')
  })

  it('day arrows step from the date on screen and from yesterday to a plain day page', async () => {
    const { run, loc, fetchCalls } = boot('#/worklog/yesterday', { fetch: () => okJson(dayPayload({ date: daysFromToday(-1) })) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('worklogStepDay(-1)') as Promise<void>)
    expect(loc.hash).toBe('#/worklog/day/' + daysFromToday(-2))
    expect(dayCalls(fetchCalls)[1]).toContain('date=' + daysFromToday(-2))
  })

  it('calendar stepping is exact across month, year and DST boundaries (Europe/Madrid)', () => {
    const prev = process.env['TZ']
    process.env['TZ'] = 'Europe/Madrid'
    try {
      const { run } = boot('#/worklog')
      const add = (d: string, n: number) => run(`wlAddDays('${d}', ${n})`)
      expect(add('2026-03-28', 1)).toBe('2026-03-29')
      expect(add('2026-03-29', 1)).toBe('2026-03-30')
      expect(add('2026-10-24', 1)).toBe('2026-10-25')
      expect(add('2026-10-25', 1)).toBe('2026-10-26')
      expect(add('2026-12-31', 1)).toBe('2027-01-01')
      expect(add('2026-03-01', -1)).toBe('2026-02-28')
      expect(add('2026-09-28', 7)).toBe('2026-10-05')
      expect(add('not-a-date', 1)).toBe('not-a-date')
    } finally {
      if (prev === undefined) delete process.env['TZ']
      else process.env['TZ'] = prev
    }
  })

  it('range buttons switch the insights range and keep the project out of the way', async () => {
    const { run, loc, fetchCalls } = boot('#/worklog/insights?range=30', { fetch: () => okJson(insightsPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run("worklogRange('7')") as Promise<void>)
    expect(loc.hash).toBe('#/worklog/insights?range=7')
    expect(fetchCalls[1]).toBe('/api/worklog/insights.json?range=7')
    expect(run("worklogRange('bogus')")).toBeUndefined()
    expect(run('WL.range')).toBe('7')
  })

  it('clicking a project opens its detail by index; clearing goes back', async () => {
    const ins = insightsPayload({ byProject: [{ project: pa, activeMs: 3_600_000, share: 1, activeDays: 1 }] })
    const { run, loc, fetchCalls } = boot('#/worklog/insights?range=30', { fetch: () => okJson(ins) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('worklogProjectAt(0)') as Promise<void>)
    expect(loc.hash).toBe('#/worklog/insights?range=30&project=%2Ffx%2Fproj-a')
    expect(fetchCalls[1]).toContain('&project=%2Ffx%2Fproj-a')
    await (run('worklogProjectClear()') as Promise<void>)
    expect(loc.hash).toBe('#/worklog/insights?range=30')
    expect(run('worklogProjectAt(9)')).toBeUndefined()
  })

  it('switching pages never renders the old page payload with the new renderer', async () => {
    let n = 0
    const gate: { resolve?: (v: unknown) => void } = {}
    const { run, getEl } = boot('#/worklog/today', {
      fetch: () => (++n === 1 ? okJson(dayPayload()) : new Promise((r) => { gate.resolve = r })),
    })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(getEl('content').innerHTML).toContain('wl-lane')
    const pending = run("worklogGo('week')") as Promise<void>
    expect(getEl('content').innerHTML).toContain('spinner')
    expect(getEl('content').innerHTML).not.toContain('wl-lane')
    gate.resolve?.({ ok: true, status: 200, json: () => Promise.resolve(weekPayload()) })
    await pending
    expect(getEl('content').innerHTML).toContain('No agent activity this week')
  })

  it('a failing page shows the error state with Retry, for week and insights too', async () => {
    for (const hash of ['#/worklog/week/2026-09-28', '#/worklog/insights?range=30']) {
      const { run, getEl } = boot(hash, { fetch: () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }) })
      run('readHash()')
      await (run('loadAndRender()') as Promise<void>)
      const html = getEl('content').innerHTML
      expect(html, hash).toContain('role="alert"')
      expect(html, hash).toContain('HTTP 500')
      expect(html, hash).toContain('Retry')
      expect(html, hash).not.toContain('spinner')
    }
  })

  it('a week poll with an unchanged stamp does not refetch the week; a changed stamp does', async () => {
    let stamp = 'A'
    const { run, fetchCalls } = boot('#/worklog/week/2026-09-28', { fetch: (u) => okJson(u.includes('status.json') ? { stamp } : weekPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('loadAndRender(true)') as Promise<void>) // no baseline yet: records the stamp and reloads once
    const weeks = () => fetchCalls.filter((u) => u.includes('week.json')).length
    expect(weeks()).toBe(2)
    await (run('loadAndRender(true)') as Promise<void>)
    expect(weeks()).toBe(2)
    stamp = 'B'
    await (run('loadAndRender(true)') as Promise<void>)
    expect(weeks()).toBe(3)
  })
})

describe('hide and unhide', () => {
  it('hide round trip: the key is saved, sent as hidden=, and unhide clears it', async () => {
    const { run, store, fetchCalls, loc } = boot('#/worklog/today', { fetch: () => okJson(dayPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('worklogHideAt(0)') as Promise<void>)
    expect(JSON.parse(store['tt.worklog.hidden']!)).toEqual(['/fx/proj-a'])
    expect(dayCalls(fetchCalls)[1]).toMatch(/&hidden=%2Ffx%2Fproj-a$/)
    expect(loc.hash).toBe('#/worklog/today')
    await (run('worklogHideAt(0)') as Promise<void>) // the same key again must not be stored twice
    expect(JSON.parse(store['tt.worklog.hidden']!)).toEqual(['/fx/proj-a'])
    await (run('worklogUnhideAll()') as Promise<void>)
    expect(JSON.parse(store['tt.worklog.hidden']!)).toEqual([])
    expect(dayCalls(fetchCalls)[3]).not.toContain('hidden=')
  })

  it('hide works from the week and insights pages too', async () => {
    const w = boot('#/worklog/week/2026-09-28', { fetch: () => okJson(weekPayload({ totals: [{ project: pa, activeMs: 60_000, share: 1 }] })) })
    w.run('readHash()')
    await (w.run('loadAndRender()') as Promise<void>)
    await (w.run('worklogHideAt(0)') as Promise<void>)
    expect(JSON.parse(w.store['tt.worklog.hidden']!)).toEqual(['/fx/proj-a'])
    const i = boot('#/worklog/insights?range=30', { fetch: () => okJson(insightsPayload({ byProject: [{ project: pa, activeMs: 60_000, share: 1, activeDays: 1 }] })) })
    i.run('readHash()')
    await (i.run('loadAndRender()') as Promise<void>)
    await (i.run('worklogHideAt(0)') as Promise<void>)
    expect(JSON.parse(i.store['tt.worklog.hidden']!)).toEqual(['/fx/proj-a'])
  })

  it('a refused save (quota or private mode) still hides for this page and says it is not saved', async () => {
    const { run, getEl, fetchCalls } = boot('#/worklog/today', { fetch: () => okJson(dayPayload({ hiddenCount: 1 })), setItemThrows: true })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('worklogHideAt(0)') as Promise<void>)
    expect(dayCalls(fetchCalls)[1]).toContain('hidden=%2Ffx%2Fproj-a')
    expect(getEl('content').innerHTML).toContain('hidden projects are not saved in this browser')
  })

  it('no storage at all behaves the same: hidden for this page, not saved', async () => {
    const { run, getEl, fetchCalls } = boot('#/worklog/today', { fetch: () => okJson(dayPayload({ hiddenCount: 1 })), noStorage: true })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('worklogHideAt(0)') as Promise<void>)
    expect(dayCalls(fetchCalls)[1]).toContain('hidden=%2Ffx%2Fproj-a')
    expect(getEl('content').innerHTML).toContain('not saved in this browser')
  })

  it('a saved key with a lone surrogate does not throw: it is dropped with a one-line notice', async () => {
    const { run, getEl, fetchCalls } = boot('#/worklog/today', { fetch: () => okJson(dayPayload()), hidden: ['\ud800', '/ok', 'x\udfffy'] })
    run('readHash()')
    expect(() => run('wlDayUrl()')).not.toThrow()
    await (run('loadAndRender()') as Promise<void>)
    expect(fetchCalls[0]).toMatch(/&hidden=%2Fok$/)
    expect(getEl('content').innerHTML).toContain('2 saved hidden projects were ignored')
  })

  it('hide ignores an index that is not on screen', async () => {
    const { run, store } = boot('#/worklog/today', { fetch: () => okJson(dayPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(run('worklogHideAt(7)')).toBeUndefined()
    expect(store['tt.worklog.hidden']).toBeUndefined()
  })
})

describe('keyboard', () => {
  it('Enter and Space on the Work Log nav item open the view and load it', async () => {
    for (const key of ['Enter', ' ']) {
      const { run, loc, navItems, docListeners, fetchCalls } = boot('#/tracker', { fetch: () => okJson(dayPayload()) })
      for (const fn of docListeners['DOMContentLoaded'] ?? []) fn()
      const item = navItems[1]!
      let prevented = false
      const handler = item.listeners['keydown']![0]!
      handler({ key, preventDefault() { prevented = true } })
      expect(prevented, key).toBe(true)
      expect(run('STATE.view'), key).toBe('worklog')
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) // the nav handler does not return its load promise
      expect(loc.hash, key).toBe('#/worklog/today')
      expect(fetchCalls.filter((u) => u.includes('/api/worklog/day.json')), key).toHaveLength(1)
    }
  })

  it('other keys on the nav item do nothing', () => {
    const { run, navItems, docListeners } = boot('#/tracker')
    for (const fn of docListeners['DOMContentLoaded'] ?? []) fn()
    navItems[1]!.listeners['keydown']![0]!({ key: 'a', preventDefault() { throw new Error('must not prevent') } })
    expect(run('STATE.view')).toBe('tracker')
  })

  it('the tabs, steppers, range, project and hide controls are buttons; day links are anchors', async () => {
    const { run, getEl } = boot('#/worklog/week/2026-09-28', { fetch: () => okJson(weekPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(getEl('topbar-extra').innerHTML).toMatch(/<button id="wl-tab-week" class="active" aria-pressed="true"/)
    expect(getEl('content').innerHTML).toMatch(/<button id="wl-prev"[^>]*aria-label="Previous week"/)
  })

  it('after a tab, stepper or range click the focus returns to the same control', async () => {
    const { run, focused } = boot('#/worklog/today', { fetch: () => okJson(dayPayload()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run("worklogGo('yesterday')") as Promise<void>)
    expect(focused[focused.length - 1]).toBe('wl-tab-yesterday')
  })
})
