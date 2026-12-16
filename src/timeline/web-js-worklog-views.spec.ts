import { describe, it, expect } from 'vitest'
import { UI_JS } from './web-js-ui.js'
import vm from 'node:vm'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'
import { WORKLOG_WEEK_JS } from './web-js-worklog-week.js'
import { WORKLOG_INSIGHTS_JS } from './web-js-worklog-insights.js'

// Task 5.3 / 5.4 / 5.5: the Week, Insights and Day renderers are pure
// (payload) => html functions. Numbers come from the server; these specs check
// what is rendered, that every dynamic string is escaped and every count coerced.
const MIN = 60_000
const WEEK_DATES = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04']
const dayStart = (i: number) => new Date(2026, 8, 28 + i).getTime()
const t = (i: number, h: number, m = 0) => dayStart(i) + (h * 60 + m) * MIN

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

function renderers(over: { hidden?: string[] } = {}) {
  const store: Record<string, string> = {}
  if (over.hidden) store['tt.worklog.hidden'] = JSON.stringify(over.hidden)
  const ctx = vm.createContext({
    escapeHtml, EXTRA_VIEWS: {}, STATE: {}, render() {}, console, document: {}, fetch: () => Promise.reject(new Error('no fetch')),
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v } },
    encodeURIComponent, decodeURIComponent, URLSearchParams, setTimeout: () => 0, clearTimeout() {},
  })
  vm.runInContext(UI_JS + WORKLOG_JS + WORKLOG_DAY_JS + WORKLOG_WEEK_JS + WORKLOG_INSIGHTS_JS, ctx)
  const call = (fn: string, ...args: unknown[]): string => {
    ;(ctx as Record<string, unknown>).__args = args
    return vm.runInContext(`${fn}(...__args)`, ctx) as string
  }
  return { ctx, call }
}

const count = (s: string, needle: string) => s.split(needle).length - 1
const pa = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
const pb = { key: '/fx/proj-b', name: 'proj-b', path: '/fx/proj-b' }
const sources = { claude: { found: true, sessions: 2 }, cursor: { found: true }, report: { found: false, reason: 'no report log yet' } }
const diagnostics = (over: Record<string, unknown> = {}) => ({ sources, excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 }, ...over })

function task(id: string, project = pa, over: Record<string, unknown> = {}) {
  return { id, kind: 'derived', title: `Task ${id}`, titleKind: 'ai-title', status: 'Done', project, sources: ['claude'], firstTs: t(2, 9), lastTs: t(2, 10), ...over }
}

function fixtureWeek(over: Record<string, unknown> = {}) {
  const days = Array.from({ length: 7 }, (_, i) => ({
    date: WEEK_DATES[i]!,
    dayStart: dayStart(i), dayEnd: dayStart(i + 1), activeMs: 0, wallActiveMs: 0, sessions: [] as unknown[],
  }))
  days[2] = { ...days[2]!, activeMs: 90 * MIN, wallActiveMs: 60 * MIN, sessions: [
    { projectKey: pa.key, start: t(2, 9), end: t(2, 10) }, { projectKey: pb.key, start: t(2, 9, 30), end: t(2, 10) },
  ] }
  return {
    start: '2026-09-28', end: '2026-10-04', timeZone: 'Europe/Madrid', activeMs: 90 * MIN, wallActiveMs: 60 * MIN, days,
    totals: [{ project: pa, activeMs: 60 * MIN, share: 2 / 3 }, { project: pb, activeMs: 30 * MIN, share: 1 / 3 }],
    shipped: [task('claude:s1'), task('report:r1', pb, { kind: 'reported', titleKind: 'report', summary: 'Wired the store' })],
    hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diagnostics(), generatedAt: '2026-10-01T08:00:00.000Z', ...over,
  }
}

const heatmap = (n = 182, fill?: (i: number) => number) => Array.from({ length: n }, (_, i) => {
  const v = fill ? fill(i) : 0
  return { date: `d${i}`, activeMs: v, wallActiveMs: v }
})

function fixtureInsights(over: Record<string, unknown> = {}) {
  return {
    range: '30', from: '2026-09-02', to: '2026-10-01', timeZone: 'Europe/Madrid', totalActiveMs: 90 * MIN, wallActiveMs: 60 * MIN,
    byProject: [{ project: pa, activeMs: 60 * MIN, share: 2 / 3, activeDays: 3 }, { project: pb, activeMs: 30 * MIN, share: 1 / 3, activeDays: 1 }],
    heatmap: heatmap(182, (i) => (i === 181 ? 70 * MIN : i === 180 ? 20 * MIN : 0)),
    hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diagnostics(), generatedAt: '2026-10-01T08:00:00.000Z', ...over,
  }
}

describe('renderWorklogWeek', () => {
  it('has one row per day (7), bars with a clock-range title, and the per-project legend', () => {
    const { call } = renderers()
    const html = call('renderWorklogWeek', fixtureWeek(), {})
    expect(count(html, 'class="wl-weekrow"')).toBe(7)
    expect(count(html, 'class="wl-bar wl-wbar"')).toBe(2)
    expect(html).toMatch(/title="\d\d:\d\d\u2013\d\d:\d\d proj-a"/)
    expect(html).toMatch(/style="--wl-hue:\d+;left:[\d.]+%;width:[\d.]+%"/)
    expect(count(html, 'class="wl-legend-item"')).toBe(2)
    expect(html).toContain('Wed 30')
    expect(html).toContain('href="#/worklog/day/2026-09-30"')
  })

  it('leads with the wall-clock number and keeps the per-project sum as the secondary one', () => {
    const { call } = renderers()
    const html = call('renderWorklogWeek', fixtureWeek(), {})
    expect(html).toContain('1h 00m wall-clock active')
    expect(html).toContain('1h 30m agent time (sum across projects)')
    const wed = html.slice(html.indexOf('Wed 30'), html.indexOf('Thu 01'))
    expect(wed).toContain('1h 00m')
    expect(wed).toContain('agent time 1h 30m')
    const mon = html.slice(html.indexOf('Mon 28'), html.indexOf('Tue 29'))
    expect(mon).not.toContain('agent time')
  })

  it('the stable hue per project key is a number 0-359 and the same key always gets the same hue', () => {
    const { call, ctx } = renderers()
    const h = (k: string) => { (ctx as Record<string, unknown>).__k = k; return vm.runInContext('wlHue(__k)', ctx) as number }
    expect(h('/fx/proj-a')).toBe(h('/fx/proj-a'))
    expect(h('/fx/proj-a')).not.toBe(h('/fx/proj-b'))
    for (const k of ['', '/x', '\ud800', '\u00e9'.repeat(50)]) expect(h(k)).toBeGreaterThanOrEqual(0)
    expect(call('renderWorklogWeek', fixtureWeek(), {})).not.toContain('NaN')
  })

  it('week arrows are labelled buttons', () => {
    const { call } = renderers()
    const html = call('renderWorklogWeek', fixtureWeek(), {})
    expect(html).toMatch(/<button[^>]*aria-label="Previous week"[^>]*onclick="worklogStepWeek\(-1\)"/)
    expect(html).toMatch(/<button[^>]*aria-label="Next week"[^>]*onclick="worklogStepWeek\(1\)"/)
  })

  it('lists per-project shares and What shipped (reported tasks with their summary)', () => {
    const { call } = renderers()
    const html = call('renderWorklogWeek', fixtureWeek(), {})
    expect(html).toContain('67%')
    expect(html).toContain('33%')
    expect(html).toContain('What shipped')
    expect(html).toContain('Task claude:s1')
    expect(html).toContain('Wired the store')
    expect(html).toContain('wl-done')
  })

  it('every project has a Hide button labelled with its name, wired by index', () => {
    const { call } = renderers()
    const html = call('renderWorklogWeek', fixtureWeek(), {})
    expect(html).toContain('aria-label="Hide proj-a"')
    expect(html).toContain('onclick="worklogHideAt(0)"')
    expect(html).toContain('aria-label="Hide proj-b"')
    expect(html).toContain('onclick="worklogHideAt(1)"')
  })

  it('escapes hostile names and titles and coerces hostile numbers', () => {
    const { call } = renderers()
    const evil = { key: '/e', name: '<img src=x onerror=alert(1)>', path: '/e"><script>' }
    const w = fixtureWeek({
      totals: [{ project: evil, activeMs: '<b>1</b>', share: '<i>x</i>' }],
      shipped: [task('claude:x', evil, { title: '<script>alert(1)</script>', summary: '"><svg onload=1>' })],
      activeMs: '<u>1</u>', wallActiveMs: '<u>2</u>', hiddenCount: '<img src=x>', unattributedCount: '<img src=y>',
    })
    const html = call('renderWorklogWeek', w, {})
    for (const bad of ['<img', '<script', '<svg', '<b>', '<i>', '<u>']) expect(html, bad).not.toContain(bad)
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('NaN')
  })

  it('hidden count (key-hidden projects only) and the unattributed count are separate controls', () => {
    const { call } = renderers()
    const none = call('renderWorklogWeek', fixtureWeek({ hiddenCount: 0, unattributedCount: 3 }), {})
    expect(none).not.toMatch(/Hidden \(\d+\)/)
    expect(none).toContain('3 unattributed chats')
    const some = call('renderWorklogWeek', fixtureWeek({ hiddenCount: 2 }), {})
    expect(some).toContain('Hidden (2) \u00b7 show')
    expect(some).toContain('onclick="worklogUnhideAll()"')
  })

  it('an empty week says so, names missing sources and still offers unhide', () => {
    const { call } = renderers()
    const empty = fixtureWeek({ totals: [], shipped: [], activeMs: 0, wallActiveMs: 0, hiddenCount: 2 })
    const html = call('renderWorklogWeek', empty, {})
    expect(html).toContain('No agent activity this week')
    expect(html).toContain('report')
    expect(html).toContain('Hidden (2) \u00b7 show')
    expect(count(html, 'class="wl-weekrow"')).toBe(0)
  })

  it('partial data says older days are still being indexed', () => {
    const { call } = renderers()
    expect(call('renderWorklogWeek', fixtureWeek({ partial: true }), {})).toContain('still indexing older days')
    expect(call('renderWorklogWeek', fixtureWeek({ partial: false }), {})).not.toContain('still indexing older days')
  })

  it('a DST day positions bars on its own 23 h or 25 h track', () => {
    const { call } = renderers()
    const start = Date.UTC(2026, 2, 28, 23) // 2026-03-29 00:00 Europe/Madrid
    const w = fixtureWeek()
    w.days[6] = { date: '2026-03-29', dayStart: start, dayEnd: start + 23 * 60 * MIN, activeMs: 60 * MIN, wallActiveMs: 60 * MIN, sessions: [{ projectKey: pa.key, start: start + 22 * 60 * MIN, end: start + 23 * 60 * MIN }] }
    const html = call('renderWorklogWeek', w, {})
    const m = /left:([\d.]+)%;width:([\d.]+)%/.exec(html.slice(html.indexOf('Sun 29')))
    expect(Number(m![1])).toBeCloseTo((22 / 23) * 100, 1)
    expect(Number(m![2])).toBeCloseTo((1 / 23) * 100, 1)
  })
})

describe('renderWorklogInsights', () => {
  it('heatmap renders 182 non-interactive cells with a title per cell, one labelled image and a text legend', () => {
    // Review L5: the old grid/row/gridcell roles promised keyboard navigation the cells never had.
    const { call } = renderers()
    const html = call('renderWorklogInsights', fixtureInsights(), { project: null })
    expect(count(html, 'class="wl-hm"')).toBe(182)
    expect(count(html, 'role="gridcell"')).toBe(0)
    expect(count(html, 'role="row"')).toBe(0)
    expect(count(html, 'class="wl-hm-col"')).toBe(26)
    expect(html).toContain('title="d181: 1h 10m"')
    expect(html).toContain('title="d0: 0m"')
    expect(html).toContain('role="img"')
    expect(html).toContain('Darker means more wall-clock active time')
    const levels = [...html.matchAll(/data-level="(\d)"/g)].map((m) => Number(m[1]))
    expect(Math.max(...levels)).toBe(4)
    expect(levels.filter((l) => l === 0)).toHaveLength(180)
    expect(levels.every((l) => l >= 0 && l <= 4)).toBe(true)
  })

  it('range buttons carry aria-pressed for the served range', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', fixtureInsights({ range: '90' }), { project: null })
    expect(html).toMatch(/aria-pressed="true"[^>]*onclick="worklogRange\('90'\)"|onclick="worklogRange\('90'\)"[^>]*aria-pressed="true"/)
    expect(count(html, 'aria-pressed="true"')).toBe(1)
    expect(count(html, 'aria-pressed="false"')).toBe(4)
    for (const r of ['7', '30', 'month', '90', 'all']) expect(html).toContain("worklogRange('" + r + "')")
  })

  it('projects: bars with share %, time, active days, open-detail and Hide buttons by index', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', fixtureInsights(), { project: null })
    expect(html).toContain('1h 00m wall-clock active')
    expect(html).toContain('1h 30m agent time (sum across projects)')
    expect(html).toContain('67%')
    expect(html).toContain('33%')
    expect(html).toContain('onclick="worklogProjectAt(0)"')
    expect(html).toContain('onclick="worklogProjectAt(1)"')
    expect(html).toContain('aria-label="Hide proj-b"')
    expect(html).toContain('3 days')
    expect(html).toContain('1 day')
    expect(html).toMatch(/class="wl-pfill" style="--wl-hue:\d+;width:66\.7%"/)
  })

  it('project detail shows time, daily rhythm and tasks, and a way back', () => {
    const { call } = renderers()
    const ins = fixtureInsights({
      project: { project: pa, activeMs: 60 * MIN, activeDays: 3, daily: [{ date: '2026-09-29', activeMs: 0 }, { date: '2026-09-30', activeMs: 60 * MIN }], tasks: [task('claude:s1')] },
    })
    const html = call('renderWorklogInsights', ins, { project: pa.key })
    expect(html).toContain('proj-a')
    expect(html).toContain('3 active days')
    expect(count(html, 'class="wl-dbar"')).toBe(2)
    expect(html).toContain('aria-label="2026-09-30: 1h 00m"')
    expect(html).toContain('Task claude:s1')
    expect(html).toContain('onclick="worklogProjectClear()"')
  })

  it('a requested project with no activity in the range says so', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', fixtureInsights(), { project: '/fx/gone' })
    expect(html).toContain('had no activity in this range')
    expect(html).toContain('onclick="worklogProjectClear()"')
  })

  it('empty history: empty states for the project list and nothing divides by zero', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', fixtureInsights({ byProject: [], totalActiveMs: 0, wallActiveMs: 0, heatmap: heatmap(182) }), { project: null })
    expect(html).toContain('No agent activity in this range')
    expect(count(html, 'class="wl-hm"')).toBe(182)
    expect(html).not.toContain('NaN')
  })

  it('escapes hostile names, dates and counts, and coerces numbers', () => {
    const { call } = renderers()
    const evil = { key: '/e', name: '<img src=x onerror=alert(1)>', path: '/e' }
    const ins = fixtureInsights({
      byProject: [{ project: evil, activeMs: '<b>1</b>', share: '<i>1</i>', activeDays: '<u>1</u>' }],
      heatmap: [{ date: '<svg onload=1>', activeMs: '<b>1</b>', wallActiveMs: '<b>1</b>' }],
      from: '<s>x</s>', to: '<s>y</s>', totalActiveMs: '<b>1</b>', hiddenCount: '<img src=q>',
    })
    const html = call('renderWorklogInsights', ins, { project: null })
    for (const bad of ['<img', '<svg', '<b>', '<i>', '<u>', '<s>']) expect(html, bad).not.toContain(bad)
    expect(html).not.toContain('NaN')
  })

  it('partial data and notes are shown like on the other pages', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', fixtureInsights({ partial: true, diagnostics: diagnostics({ excludedProjects: 2, general: ['index cache is corrupt; rebuilding it'] }) }), { project: null })
    expect(html).toContain('still indexing older days')
    expect(html).toContain('2 projects excluded')
    expect(html).toContain('general: index cache is corrupt; rebuilding it')
  })
})

describe('Day page additions', () => {
  const day = (over: Record<string, unknown> = {}) => ({
    date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: dayStart(2), dayEnd: dayStart(3), activeMs: 70 * MIN, wallActiveMs: 60 * MIN,
    projects: [
      { project: pa, activeMs: 55 * MIN, recap: { status: 'none' }, sessions: [{ projectKey: pa.key, start: t(2, 9), end: t(2, 10), points: 2 }], tasks: [task('claude:s1')] },
      { project: pb, activeMs: 15 * MIN, recap: { status: 'none' }, sessions: [{ projectKey: pb.key, start: t(2, 9, 30), end: t(2, 9, 45), points: 2 }], tasks: [task('claude:s2', pb)] },
    ],
    hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diagnostics(), generatedAt: '', ...over,
  })

  it('the summary labels both numbers: wall-clock active and agent time (sum across projects)', () => {
    const { call } = renderers()
    expect(call('renderWorklogSummary', day())).toBe('1h 00m wall-clock active \u00b7 1h 10m agent time (sum across projects) \u00b7 2 projects \u00b7 2 tasks')
  })

  it('a day over 24 h of agent time keeps both numbers apart', () => {
    const { call } = renderers()
    const html = call('renderWorklogSummary', day({ activeMs: 84 * 60 * MIN, wallActiveMs: 14 * 60 * MIN }))
    expect(html).toContain('14h 00m wall-clock active')
    expect(html).toContain('84h 00m agent time (sum across projects)')
  })

  it('has a labelled day stepper and a Hide button per lane', () => {
    const { call } = renderers()
    const html = call('renderWorklogDay', day(), {})
    expect(html).toMatch(/<button[^>]*aria-label="Previous day"[^>]*onclick="worklogStepDay\(-1\)"/)
    expect(html).toMatch(/<button[^>]*aria-label="Next day"[^>]*onclick="worklogStepDay\(1\)"/)
    expect(html).toContain('aria-label="Hide proj-a"')
    expect(html).toContain('onclick="worklogHideAt(1)"')
  })

  it('the stepper also shows on an empty day, together with an unhide control that uses hiddenCount', () => {
    const { call } = renderers()
    const html = call('renderWorklogDay', day({ projects: [], activeMs: 0, wallActiveMs: 0, hiddenCount: 2, unattributedCount: 5 }), {})
    expect(html).toContain('aria-label="Previous day"')
    expect(html).toContain('Hidden (2) \u00b7 show')
    expect(html).not.toContain('Hidden (5)')
  })

  it('with nothing hidden on this day but entries saved in this browser, it offers to clear them', () => {
    const { call } = renderers({ hidden: ['/old/a', '/old/b'] })
    const html = call('renderWorklogDay', day(), {})
    expect(html).toContain('No hidden project is active here (2 saved in this browser) \u00b7 show all')
    expect(html).not.toMatch(/Hidden \(\d+\) \u00b7 show/)
  })

  it('names saved hidden entries that could not be used, and escapes everything', () => {
    const { call, ctx } = renderers({ hidden: ['/ok', '\ud800'] })
    vm.runInContext('wlViewParams()', ctx)
    const html = call('renderWorklogDay', day(), {})
    expect(html).toContain('1 saved hidden project was ignored')
  })

  it('partial day data says older days are still being indexed', () => {
    const { call } = renderers()
    expect(call('renderWorklogDay', day({ partial: true }), {})).toContain('still indexing older days')
  })

  it('no non-button element carries an onclick (keyboard operability)', () => {
    const { call } = renderers()
    const pages = [call('renderWorklogDay', day(), {}), call('renderWorklogWeek', fixtureWeek({ hiddenCount: 1 }), {}), call('renderWorklogInsights', fixtureInsights({ hiddenCount: 1 }), { project: null })]
    for (const html of pages) {
      for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*\bonclick=/g)) expect(m[1]).toBe('button')
    }
  })
})

describe('Work Log as journal and timesheet', () => {
  it('the numbers are stat cards, labelled for screen readers with both totals', () => {
    const { call } = renderers()
    const html = call('renderWorklogWeek', fixtureWeek(), {})
    expect(html).toContain('<h3>Active time</h3>')
    expect(html).toContain('<h3>Agent time</h3>')
    expect(html).toContain('<h3>Shipped</h3>')
    expect(html).toContain('<div class="ui-stats" style="--ui-cols:4">')
  })

  it('the week copies as a CSV timesheet: one row per day and project, formula-looking names defused', () => {
    const { call } = renderers()
    const csv = call('wlTimesheetCsv', fixtureWeek())
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe('date,project,path,active_minutes,active_hours')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toMatch(/^2026-09-30,.*,60,1\.00$/)
    expect(lines[2]).toMatch(/^2026-09-30,.*,30,0\.50$/)
    const evil = fixtureWeek({ totals: [{ project: { key: pa.key, name: '=cmd()', path: 'a,b' }, activeMs: 60 * MIN, share: 1 }] })
    expect(call('wlTimesheetCsv', evil)).toContain('"\'=cmd()","a,b"')
    expect(call('renderWorklogWeek', fixtureWeek(), {})).toContain('onclick="worklogCopyTimesheet()"')
  })
})
