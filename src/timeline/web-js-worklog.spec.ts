import { describe, it, expect, afterEach } from 'vitest'
import { UI_JS } from './web-js-ui.js'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JS } from './web-js.js'
import { HTML } from './web-html.js'
import { SHELL_JS } from './web-js-shell.js'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'
import { WORKLOG_CSS } from './web-css-worklog.js'

const MIN = 60_000
const DAY_START = new Date(2026, 8, 30).getTime()
const t = (h: number, m: number) => DAY_START + (h * 60 + m) * MIN

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

const sources = (cursor: { found: boolean; reason?: string } = { found: false, reason: 'not read in this build yet' }) => ({
  claude: { found: true, sessions: 2 },
  cursor,
  report: { found: false, reason: 'no report log yet' },
})

function fixtureDay(over: Record<string, unknown> = {}) {
  const pa = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
  const pb = { key: '/fx/proj-b', name: 'proj-b', path: '/fx/proj-b' }
  return {
    date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: DAY_START, dayEnd: DAY_START + 24 * 60 * MIN, activeMs: 70 * MIN,
    projects: [
      {
        project: pa, activeMs: 55 * MIN, recap: { status: 'none' },
        sessions: [{ projectKey: pa.key, start: t(8, 55), end: t(9, 50), points: 4 }],
        tasks: [{ id: 'claude:s1', kind: 'derived', title: 'Fix login', titleKind: 'ai-title', status: 'Done', project: pa, sources: ['claude'], firstTs: t(9, 0), lastTs: t(9, 50) }],
      },
      {
        project: pb, activeMs: 15 * MIN, recap: { status: 'none' },
        sessions: [{ projectKey: pb.key, start: t(13, 55), end: t(14, 10), points: 2 }],
        tasks: [{ id: 'claude:s2', kind: 'derived', title: 'Fix the login bug', titleKind: 'first-prompt', status: 'Doing', project: pb, sources: ['claude'], firstTs: t(14, 0), lastTs: t(14, 10), summary: 'Patched it' }],
      },
    ],
    hiddenCount: 0,
    diagnostics: { sources: sources(), excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 } },
    generatedAt: '2026-10-01T08:00:00.000Z',
    ...over,
  }
}

function renderers() {
  const ctx = vm.createContext({ escapeHtml, EXTRA_VIEWS: {}, STATE: {}, render() {}, console, localStorage: undefined, document: {}, fetch: () => Promise.reject(new Error('no fetch')) })
  vm.runInContext(UI_JS + WORKLOG_JS + WORKLOG_DAY_JS, ctx)
  const call = (fn: string, arg: unknown): string => {
    ;(ctx as Record<string, unknown>).__arg = arg
    return vm.runInContext(`${fn}(__arg)`, ctx) as string
  }
  return { ctx, call }
}

const count = (s: string, needle: string) => s.split(needle).length - 1

describe('work log bundle wiring', () => {
  it('JS compiles', () => {
    expect(() => new vm.Script(JS)).not.toThrow()
    expect(() => new vm.Script(WORKLOG_JS + WORKLOG_DAY_JS)).not.toThrow()
  })

  it('HTML has data-view=worklog', () => {
    expect(HTML).toContain('data-view="worklog"')
    expect(HTML).toContain('Work Log')
    expect(HTML).toContain(WORKLOG_CSS.trim().slice(0, 30))
  })

  it('every nav item is keyboard reachable (tabindex=0 role=button)', () => {
    for (const view of ['tracker', 'timeline', 'worklog']) {
      const tag = HTML.match(new RegExp('<div[^>]*data-view="' + view + '"[^>]*>'))?.[0] ?? ''
      expect(tag, view).toContain('tabindex="0"')
      expect(tag, view).toContain('role="button"')
    }
  })

  it('registers EXTRA_VIEWS.worklog after the shell', () => {
    expect(WORKLOG_JS).toContain('EXTRA_VIEWS.worklog =')
    expect(JS.indexOf(WORKLOG_JS)).toBeGreaterThan(JS.indexOf(SHELL_JS))
    expect(JS).toContain(WORKLOG_DAY_JS)
  })

  it('new work log files stay within the 400-line budget', () => {
    for (const f of ['web-js-worklog.ts', 'web-js-worklog-day.ts', 'web-js-worklog-week.ts', 'web-js-worklog-insights.ts', 'web-css-worklog.ts', 'server-worklog.ts', 'server-worklog-params.ts']) {
      expect(readFileSync(join(__dirname, f), 'utf8').split('\n').length, f).toBeLessThanOrEqual(400)
    }
  })
})

describe('work log Today renderers', () => {
  it('renders data notes, excluded and hidden counts under the summary, escaped', () => {
    const { call } = renderers()
    const day = fixtureDay({
      hiddenCount: 1,
      diagnostics: {
        sources: { ...sources(), claude: { found: true, sessions: 2, notes: ['3 malformed or truncated transcript line(s) skipped', '<b>x</b>'] } },
        excludedProjects: 2, logProblems: [], indexing: { done: true, percent: 100 },
      },
    })
    const html = call('renderWorklogDay', day)
    expect(html).toContain('class="wl-data-notes"')
    expect(html).toContain('claude: 3 malformed or truncated transcript line(s) skipped')
    expect(html).toContain('claude: &lt;b&gt;x&lt;/b&gt;')
    expect(html).toContain('2 projects excluded')
    expect(html).toContain('1 project hidden')
    expect(html).not.toContain('<b>')
    expect(html.indexOf('wl-summary-line')).toBeLessThan(html.indexOf('wl-data-notes'))
    expect(html.indexOf('wl-data-notes')).toBeLessThan(html.indexOf('wl-lanes'))
  })

  it('no notes line when nothing to report', () => {
    const { call } = renderers()
    expect(call('renderWorklogDay', fixtureDay())).not.toContain('wl-data-notes')
  })

  it('tick labels use the real local clock hour on a 23 h DST day (Europe/Madrid 2026-03-29)', () => {
    const prev = process.env['TZ']
    process.env['TZ'] = 'Europe/Madrid'
    try {
      const start = new Date(2026, 2, 29).getTime()
      const end = new Date(2026, 2, 30).getTime()
      expect((end - start) / 3_600_000).toBe(23)
      const { call } = renderers()
      const html = call('renderProjectLanes', fixtureDay({ projects: [], dayStart: start, dayEnd: end }))
      const labels = [...html.matchAll(/class="wl-tick"[^>]*>(\d\d)</g)].map((m) => m[1])
      // window is 8..18 elapsed hours: elapsed 8 h after midnight is 09:00 local after the 02:00 -> 03:00 jump
      expect(labels).toEqual(['09', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19'])
    } finally {
      if (prev === undefined) delete process.env['TZ']
      else process.env['TZ'] = prev
    }
  })

  it('fmtActive formats hours and minutes', () => {
    const { call } = renderers()
    expect(call('fmtActive', 70 * MIN)).toBe('1h 10m')
    expect(call('fmtActive', 5 * MIN)).toBe('5m')
    expect(call('fmtActive', 125 * MIN)).toBe('2h 05m')
    expect(call('fmtActive', 0)).toBe('0m')
  })

  // P5 carry-in 3: the sum across projects can pass 24 h, so it is labelled "agent time" (the wall-clock union leads
  // when the payload has it; this fixture predates it).
  it('header shows 1h 10m agent time (sum across projects)', () => {
    const { call } = renderers()
    expect(call('renderWorklogSummary', fixtureDay())).toBe('1h 10m agent time (sum across projects) \u00b7 2 projects \u00b7 2 tasks')
  })

  it('lane count = project count, wl-bar count = session count', () => {
    const { call } = renderers()
    const html = call('renderProjectLanes', fixtureDay())
    expect(count(html, 'class="wl-lane"')).toBe(2)
    expect(count(html, 'class="wl-bar"')).toBe(2)
    expect(html).toMatch(/title="\d\d:\d\d\u2013\d\d:\d\d"/)
    expect(html).toContain('55m')
    expect(html).toContain('15m')
  })

  it('bars are positioned in percent inside a window of at least 8 hours', () => {
    const { call } = renderers()
    const html = call('renderProjectLanes', fixtureDay())
    for (const m of html.matchAll(/class="wl-bar" style="left:([\d.]+)%;width:([\d.]+)%"/g)) {
      const left = Number(m[1]); const width = Number(m[2])
      expect(left).toBeGreaterThanOrEqual(0)
      expect(left + width).toBeLessThanOrEqual(100.01)
    }
    expect(count(html, 'class="wl-bar"')).toBe(2)
  })

  it('task list marks status as text and shows summaries', () => {
    const { call } = renderers()
    const html = call('renderTaskList', fixtureDay())
    expect(html).toContain('Doing')
    expect(html).toContain('Done')
    expect(html).toContain('wl-doing')
    expect(html).toContain('wl-done')
    expect(html).toContain('Patched it')
    expect(html.indexOf('Fix the login bug')).toBeLessThan(html.indexOf('Fix login'))
  })

  it('empty projects shows the empty-state text', () => {
    const { call } = renderers()
    const html = call('renderWorklogDay', fixtureDay({ projects: [], activeMs: 0 }))
    expect(html).toContain('No agent activity on this day')
    expect(count(html, 'class="wl-lane"')).toBe(0)
  })

  it('found:false source is named in the empty state', () => {
    const { call } = renderers()
    const html = call('renderWorklogDay', fixtureDay({ projects: [], activeMs: 0 }))
    expect(html).toContain('cursor')
    expect(html).toContain('not read in this build yet')
    expect(html).toContain('report')
    expect(html).not.toContain('claude:')
  })

  it('a title <script> renders as &lt;script&gt;', () => {
    const { call } = renderers()
    const day = fixtureDay()
    day.projects[0]!.tasks[0]!.title = '<script>alert(1)</script>'
    day.projects[0]!.project.name = '<img src=x onerror=alert(1)>'
    const html = call('renderWorklogDay', day)
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img')
  })
})

// ---- vm-level behavior of the real worklog view inside the full bundle ----

interface FakeEl {
  innerHTML: string; textContent: string; disabled: boolean; value: string
  dataset: Record<string, string>; style: Record<string, string>
  classList: { toggle(): void; add(): void; remove(): void }
  addEventListener(): void; querySelector(): null; querySelectorAll(): never[]; remove(): void
}

function bootWorklog(hash: string, opts: { fetch?: (url: string) => Promise<unknown>; hidden?: string[] } = {}) {
  const els = new Map<string, FakeEl>()
  const el = (): FakeEl => ({
    innerHTML: '', textContent: '', disabled: false, value: '', dataset: {}, style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], remove() {},
  })
  const getEl = (id: string) => {
    let e = els.get(id)
    if (!e) { e = el(); els.set(id, e) }
    return e
  }
  const timeouts: number[] = []
  const fetchCalls: string[] = []
  const sandbox: Record<string, unknown> = {
    location: { hash },
    document: { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, getElementById: getEl, createElement: el, body: { appendChild() {} } },
    window: { addEventListener() {} },
    fetch: (url: string) => { fetchCalls.push(url); return (opts.fetch ?? (() => Promise.reject(new Error('no network in test'))))(url) },
    setTimeout: (_fn: unknown, ms: number) => { timeouts.push(ms); return 0 },
    clearTimeout() {},
    console: { ...console, error() {}, warn() {} },
    URLSearchParams, encodeURIComponent, decodeURIComponent,
    localStorage: { getItem: (k: string) => (k === 'tt.worklog.hidden' && opts.hidden ? JSON.stringify(opts.hidden) : null) },
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(JS, ctx)
  const run = (code: string) => vm.runInContext(code, ctx)
  return { run, loc: sandbox.location as { hash: string }, getEl, timeouts, fetchCalls, setHidden: (h: string[]) => { opts.hidden = h } }
}

const okJson = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('worklog view: hash routing through the real registry', () => {
  it('#/worklog and unknown segments select the today page and write #/worklog/today', () => {
    for (const h of ['#/worklog', '#/worklog/today', '#/worklog/bogus']) {
      const { run, loc } = bootWorklog(h)
      run('readHash()')
      expect(run('STATE.view')).toBe('worklog')
      expect(run('WL.page')).toBe('today')
      run('setHash()')
      expect(loc.hash).toBe('#/worklog/today')
    }
  })

  it('#/worklog/yesterday, day, week and insights round-trip', () => {
    const cases: Array<[string, string]> = [
      ['#/worklog/yesterday', '#/worklog/yesterday'],
      ['#/worklog/day/2026-09-30', '#/worklog/day/2026-09-30'],
      ['#/worklog/week/2026-09-28', '#/worklog/week/2026-09-28'],
      ['#/worklog/insights?range=90&project=%2Ffx%2Fproj-a', '#/worklog/insights?range=90&project=%2Ffx%2Fproj-a'],
    ]
    for (const [input, expected] of cases) {
      const { run, loc } = bootWorklog(input)
      run('readHash()')
      run('setHash()')
      expect(loc.hash, input).toBe(expected)
    }
  })

  it('malformed day dates and ranges fall back safely', () => {
    const a = bootWorklog('#/worklog/day/not-a-date')
    a.run('readHash()')
    expect(a.run('WL.page')).toBe('today')
    const b = bootWorklog('#/worklog/insights?range=999')
    b.run('readHash()')
    expect(b.run('WL.range')).toBe('30')
  })

  it('pollMs is 5000 and schedulePoll uses it', () => {
    const { run, timeouts } = bootWorklog('#/worklog')
    run('readHash()')
    expect(run("EXTRA_VIEWS.worklog.pollMs()")).toBe(5000)
    run('schedulePoll()')
    expect(timeouts).toEqual([5000])
  })

  it('render fills the content area and topbar, and keeps the period/provider filters on', () => {
    const { run, getEl } = bootWorklog('#/worklog')
    run('readHash()')
    run('WL.data = ' + JSON.stringify(fixtureDay()))
    run('render()')
    const content = getEl('content').innerHTML
    expect(content).toContain('class="wl-lane"')
    expect(content).toContain('Fix login')
    expect(getEl('topbar-title').textContent).toBe('Work Log')
    expect(getEl('topbar-extra').innerHTML).toContain('aria-pressed="true"')
    expect(getEl('topbar-extra').innerHTML).toContain('Insights')
    expect(getEl('period').disabled).toBe(false)
    expect(getEl('provider').disabled).toBe(false)
  })
})

describe('worklog view: hidden keys in the day URL (repeated hidden= params)', () => {
  it('a key containing a comma is sent as its own hidden= param', async () => {
    const { run, fetchCalls } = bootWorklog('#/worklog', { fetch: () => okJson(fixtureDay()), hidden: ['/Users/me/a,b', '/fx/proj-b'] })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(fetchCalls[0]).toMatch(/&hidden=%2FUsers%2Fme%2Fa%2Cb&hidden=%2Ffx%2Fproj-b$/)
  })

  it('sends at most 200 keys (dropping the oldest) and drops keys over 1024 chars', () => {
    const keys = Array.from({ length: 250 }, (_, i) => '/k/' + i)
    keys.push('/long/' + 'x'.repeat(2000))
    const { run } = bootWorklog('#/worklog', { hidden: keys })
    const url = run('wlDayUrl()') as string
    const sent = [...url.matchAll(/hidden=([^&]+)/g)].map((m) => decodeURIComponent(m[1]!))
    expect(sent).toHaveLength(200)
    expect(sent[sent.length - 1]).toBe('/k/249')
    expect(sent[0]).toBe('/k/50')
    expect(sent.some((k) => k.startsWith('/long/'))).toBe(false)
  })
})

describe('worklog view: hidden keys total encoded size', () => {
  it('keeps the newest keys whose encoded hidden= params total at most 8000 bytes', () => {
    const keys = Array.from({ length: 30 }, (_, i) => '/p' + String(i).padStart(2, '0') + '/' + '\u00e9'.repeat(300))
    const { run } = bootWorklog('#/worklog', { hidden: keys })
    const url = run('wlDayUrl()') as string
    const params = url.slice(url.indexOf('&hidden='))
    expect(params.length).toBeLessThanOrEqual(8000)
    const sent = [...url.matchAll(/hidden=([^&]+)/g)].map((m) => decodeURIComponent(m[1]!))
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.length).toBeLessThan(30)
    expect(sent[sent.length - 1]).toBe(keys[29])
    expect(sent).toEqual(keys.slice(30 - sent.length))
  })
})

describe('work log empty state escaping', () => {
  it('escapes a non-numeric hiddenCount in the empty state', () => {
    const { call } = renderers()
    const html = call('renderWorklogDay', fixtureDay({ projects: [], hiddenCount: '<img src=x onerror=alert(1)>' as unknown as number }))
    expect(html).not.toContain('<img')
    expect(html).toContain('wl-empty')
  })
})

describe('worklog view: URL moving while a load is in flight', () => {
  it('re-issues the load for the current URL once instead of discarding the result', async () => {
    const first = deferred<unknown>()
    let calls = 0
    const { run, fetchCalls, getEl, setHidden } = bootWorklog('#/worklog', {
      fetch: () => (++calls === 1 ? first.promise : okJson(fixtureDay())),
    })
    run('readHash()')
    const pending = run('loadAndRender()') as Promise<void>
    setHidden(['/fx/proj-b'])
    first.resolve({ ok: true, status: 200, json: () => Promise.resolve(fixtureDay({ activeMs: 1 })) })
    await pending
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[1]).toContain('hidden=%2Ffx%2Fproj-b')
    const html = getEl('content').innerHTML
    expect(html).toContain('class="wl-lane"')
    expect(html).not.toContain('spinner')
  })

  it('a URL that keeps moving ends in an error, never a perpetual Loading', async () => {
    let n = 0
    const { run, fetchCalls, getEl, setHidden } = bootWorklog('#/worklog', {
      fetch: () => { setHidden(['/k/' + ++n]); return okJson(fixtureDay()) },
    })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(fetchCalls).toHaveLength(2)
    const html = getEl('content').innerHTML
    expect(html).not.toContain('spinner')
    expect(html).toContain('role="alert"')
  })
})

describe('worklog view: loading, error and request de-duplication', () => {
  it('a failed day.json fetch shows an error, not an endless spinner', async () => {
    const gate = deferred<unknown>()
    const { run, getEl } = bootWorklog('#/worklog', { fetch: () => gate.promise })
    run('readHash()')
    const pending = run('loadAndRender()') as Promise<void>
    expect(getEl('content').innerHTML).toContain('spinner')
    gate.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
    await pending
    const html = getEl('content').innerHTML
    expect(html).not.toContain('spinner')
    expect(html).toContain('role="alert"')
    expect(html).toContain('HTTP 500')
    expect(html).toContain('Retry')
    expect(run('WL.loading')).toBe(false)
  })

  it('a rejected fetch (network error) also ends in the error state', async () => {
    const { run, getEl } = bootWorklog('#/worklog', { fetch: () => Promise.reject(new Error('boom')) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(getEl('content').innerHTML).toContain('boom')
    expect(getEl('content').innerHTML).not.toContain('spinner')
  })

  it('a successful load renders the day and clears an earlier error', async () => {
    let fail = true
    const { run, getEl } = bootWorklog('#/worklog', { fetch: () => (fail ? Promise.reject(new Error('first')) : okJson(fixtureDay())) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(getEl('content').innerHTML).toContain('first')
    fail = false
    await (run('loadAndRender()') as Promise<void>)
    expect(getEl('content').innerHTML).toContain('class="wl-lane"')
    expect(getEl('content').innerHTML).not.toContain('role="alert"')
  })

  it('two concurrent loads for the same URL share one request', async () => {
    const gate = deferred<unknown>()
    const { run, fetchCalls, getEl } = bootWorklog('#/worklog', { fetch: () => gate.promise })
    run('readHash()')
    const a = run('loadAndRender()') as Promise<void>
    const b = run('loadAndRender()') as Promise<void>
    expect(fetchCalls).toHaveLength(1)
    gate.resolve({ ok: true, status: 200, json: () => Promise.resolve(fixtureDay()) })
    await Promise.all([a, b])
    expect(fetchCalls).toHaveLength(1)
    expect(getEl('content').innerHTML).toContain('class="wl-lane"')
  })

  it('a later load after completion fetches again', async () => {
    const { run, fetchCalls } = bootWorklog('#/worklog', { fetch: () => okJson(fixtureDay()) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    await (run('loadAndRender(true)') as Promise<void>)
    // P3 (Task 3.5): a background poll first asks status.json for the change stamp (no baseline here, so it
    // counts as changed); the day itself is still fetched again, which is what this test is about.
    expect(fetchCalls.filter((u) => u.includes('/api/worklog/day.json'))).toHaveLength(2)
  })

  it('requests today with the hidden project keys from localStorage', async () => {
    const { run, fetchCalls } = bootWorklog('#/worklog', { fetch: () => okJson(fixtureDay()), hidden: ['/fx/proj-b'] })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]).toMatch(/^\/api\/worklog\/day\.json\?date=\d{4}-\d{2}-\d{2}&hidden=%2Ffx%2Fproj-b$/)
  })

  // Task 5.5: the "coming in a later phase" placeholder is gone; the week page fetches week.json.
  it('the week page fetches week.json for its Monday and renders no placeholder', async () => {
    const { run, fetchCalls, getEl } = bootWorklog('#/worklog/week/2026-09-28', { fetch: () => okJson({ start: '2026-09-28', end: '2026-10-04', timeZone: 'Europe/Madrid', activeMs: 0, wallActiveMs: 0, days: [], totals: [], shipped: [], hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: { sources: {}, excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 } } }) })
    run('readHash()')
    await (run('loadAndRender()') as Promise<void>)
    expect(fetchCalls).toEqual(['/api/worklog/week.json?start=2026-09-28'])
    expect(getEl('content').innerHTML).not.toContain('coming in a later phase')
    expect(getEl('content').innerHTML).toContain('No agent activity this week')
  })
})
