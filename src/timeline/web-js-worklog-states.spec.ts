import { describe, it, expect } from 'vitest'
import { UI_JS } from './web-js-ui.js'
import vm from 'node:vm'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'
import { WORKLOG_WEEK_JS } from './web-js-worklog-week.js'
import { WORKLOG_INSIGHTS_JS } from './web-js-worklog-insights.js'
import { WORKLOG_CSS } from './web-css-worklog.js'

// Review fixes in the pages: the precise empty state of a project without detail, the all-range cap note, the
// unattributed checkbox state, saved hidden keys that match nothing, per-row percentages that add up, and
// stable focus ids on the controls.
const MIN = 60_000
const pa = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
const pb = { key: '/fx/proj-b', name: 'proj-b', path: '/fx/proj-b' }
const pc = { key: '/fx/proj-c', name: 'proj-c', path: '/fx/proj-c' }
const sources = { claude: { found: true, sessions: 2 }, cursor: { found: true }, report: { found: false, reason: 'no report log yet' } }
const diagnostics = { sources, excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 } }

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

function renderers(hidden: string[] = []) {
  const store: Record<string, string> = { 'tt.worklog.hidden': JSON.stringify(hidden) }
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
  return { ctx, call, store }
}

const count = (s: string, needle: string) => s.split(needle).length - 1
const heat = (n = 182) => Array.from({ length: n }, (_, i) => ({ date: `d${i}`, activeMs: i === 181 ? 70 * MIN : 0, wallActiveMs: i === 181 ? 70 * MIN : 0 }))
const insights = (over: Record<string, unknown> = {}) => ({
  range: '30', from: '2026-09-02', to: '2026-10-01', timeZone: 'Europe/Madrid', totalActiveMs: 90 * MIN, wallActiveMs: 60 * MIN,
  byProject: [{ project: pa, activeMs: 60 * MIN, share: 2 / 3, activeDays: 3 }, { project: pb, activeMs: 30 * MIN, share: 1 / 3, activeDays: 1 }],
  heatmap: heat(), hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics, generatedAt: '', ...over,
})
const dayPayload = (over: Record<string, unknown> = {}) => ({
  date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: new Date(2026, 8, 30).getTime(), dayEnd: new Date(2026, 9, 1).getTime(), activeMs: 60 * MIN, wallActiveMs: 60 * MIN,
  projects: [{ project: pa, activeMs: 60 * MIN, recap: { status: 'none' }, sessions: [{ projectKey: pa.key, start: new Date(2026, 8, 30, 9).getTime(), end: new Date(2026, 8, 30, 10).getTime(), points: 2 }], tasks: [] }],
  hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics, generatedAt: '', ...over,
})

describe('a requested project without detail', () => {
  const secret = '/Users/someone/secret-client/proj-x'
  it('hidden: says it is a hidden project, offers to unhide it and never prints the key path', () => {
    const { call } = renderers([secret])
    const html = call('renderWorklogInsights', insights({ missingProject: { state: 'hidden', name: 'proj-x' } }), { project: secret })
    expect(html).toContain('proj-x is a hidden project')
    expect(html).toContain('onclick="worklogUnhideProject()"')
    expect(html).toContain('onclick="worklogProjectClear()"')
    expect(html).not.toContain('secret-client')
  })

  it('no activity, and active only outside the range, are different messages', () => {
    const { call } = renderers()
    const none = call('renderWorklogInsights', insights({ missingProject: { state: 'none', name: 'proj-x' } }), { project: secret })
    expect(none).toContain('proj-x had no activity in this range')
    expect(none).not.toContain('hidden project')
    const outside = call('renderWorklogInsights', insights({ missingProject: { state: 'outside-range', name: 'proj-x' } }), { project: secret })
    expect(outside).toContain('proj-x had no activity in this range, it was active earlier')
    expect(none).not.toContain('secret-client')
    expect(outside).not.toContain('secret-client')
  })

  it('names the cap when history reaches it, and escapes the name', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', insights({ capped: true, cappedFromDay: '2021-09-27', missingProject: { state: 'none', name: '<img src=x>' } }), { project: secret })
    expect(html).toContain('history before 2021-09-27 is not searched')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('secret-client')
  })

  it('without the server field (older payload) it still never prints the key', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', insights(), { project: secret })
    expect(html).toContain('had no activity in this range')
    expect(html).not.toContain('secret-client')
  })
})

describe('range=all cap note', () => {
  it('says the most recent 1830 days are shown', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', insights({ range: 'all', capped: true, cappedFromDay: '2021-09-27' }), { project: null })
    expect(html).toContain('showing the most recent 1830 days (since 2021-09-27)')
    expect(call('renderWorklogInsights', insights({ range: 'all' }), { project: null })).not.toContain('most recent 1830 days')
  })
})

describe('unattributed checkbox state', () => {
  it('is checked on every Insights state when the preference is on', () => {
    const { call } = renderers()
    const withProjects = call('renderWorklogInsights', insights({ unattributedCount: 2 }), { project: null, includeUnattributed: true })
    expect(withProjects).toMatch(/<input type="checkbox"[^>]*checked/)
    const empty = call('renderWorklogInsights', insights({ unattributedCount: 2, byProject: [], totalActiveMs: 0, wallActiveMs: 0 }), { project: null, includeUnattributed: true })
    const boxes = count(empty, 'type="checkbox"')
    expect(boxes).toBeGreaterThan(0)
    expect(count(empty, 'checked>')).toBe(boxes)
    const off = call('renderWorklogInsights', insights({ unattributedCount: 2, byProject: [], totalActiveMs: 0, wallActiveMs: 0 }), { project: null, includeUnattributed: false })
    expect(off).not.toContain('checked>')
  })
})

describe('saved hidden keys that match nothing', () => {
  it('names them next to the unhide button even when something is hidden, with a forget control', () => {
    const { call } = renderers(['/fx/proj-b', '/old/gone', '/old/other'])
    const html = call('renderWorklogDay', dayPayload({ hiddenCount: 1, hiddenKeys: ['/fx/proj-b'] }), {})
    expect(html).toContain('Hidden (1) \u00b7 show')
    expect(html).toContain('2 saved hidden keys match nothing in this range')
    expect(html).toContain('onclick="worklogForgetUnmatched()"')
  })

  it('shows nothing extra when every saved key matched, or when the server did not say', () => {
    const { call } = renderers(['/fx/proj-b'])
    expect(call('renderWorklogDay', dayPayload({ hiddenCount: 1, hiddenKeys: ['/fx/proj-b'] }), {})).not.toContain('match nothing')
    expect(call('renderWorklogDay', dayPayload({ hiddenCount: 1 }), {})).not.toContain('match nothing')
  })

  it('forgetting removes only the unmatched keys and keeps the matched one', () => {
    const { ctx, store } = renderers(['/fx/proj-b', '/old/gone'])
    ;(ctx as Record<string, unknown>).__d = dayPayload({ hiddenCount: 1, hiddenKeys: ['/fx/proj-b'] })
    vm.runInContext('WL.data = __d; WL.dataUrl = wlUrl(); wlGo = function () {}; worklogForgetUnmatched()', ctx)
    expect(JSON.parse(store['tt.worklog.hidden']!)).toEqual(['/fx/proj-b'])
  })
})

describe('per-row percentages', () => {
  const shares = (n: number) => Array.from({ length: n }, (_, i) => ({ project: { key: `/k${i}`, name: `p${i}`, path: `/k${i}` }, activeMs: MIN, share: 1 / n, activeDays: 1 }))
  const pcts = (html: string) => [...html.matchAll(/class="wl-share">(\d+)%/g)].map((m) => Number(m[1]))

  it('use largest-remainder rounding so the shares add up to 100', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', insights({ byProject: shares(3) }), { project: null })
    expect(pcts(html).reduce((a, b) => a + b, 0)).toBe(100)
    expect([...pcts(html)].sort()).toEqual([33, 33, 34])
    const seven = call('renderWorklogInsights', insights({ byProject: shares(7) }), { project: null })
    expect(pcts(seven).reduce((a, b) => a + b, 0)).toBe(100)
  })

  it('also in the week split, and two thirds and one third stay 67 and 33', () => {
    const { call } = renderers()
    const week = {
      start: '2026-09-28', end: '2026-10-04', timeZone: 'Europe/Madrid', activeMs: 0, wallActiveMs: 0, days: [], shipped: [], hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics,
      totals: [{ project: pa, activeMs: 2, share: 1 / 3 }, { project: pb, activeMs: 2, share: 1 / 3 }, { project: pc, activeMs: 2, share: 1 / 3 }],
    }
    const html = call('renderWorklogWeek', week, {})
    expect(pcts(html).reduce((a, b) => a + b, 0)).toBe(100)
    expect(pcts(call('renderWorklogInsights', insights(), { project: null }))).toEqual([67, 33])
  })

  describe('share labels', () => {
    const labels = (html: string) => [...html.matchAll(/class="wl-share">([^<]*)</g)].map((m) => m[1])
    const rows = (list: number[]) => list.map((share, i) => ({ project: { key: `/k${i}`, name: `p${i}`, path: `/k${i}` }, activeMs: MIN, share, activeDays: 1 }))
    const labelsOf = (list: number[]) => labels(renderers().call('renderWorklogInsights', insights({ byProject: rows(list) }), { project: null }))
    const sum = (ls: Array<string | undefined>) => ls.reduce((a, l) => a + (l!.startsWith('&lt;') ? 0 : parseInt(l!, 10)), 0)

    it('a tiny non-zero share shows <1% and the total stays 100 by taking from the largest', () => {
      const ls = labelsOf([0.004, 0.004, 0.992])
      expect(ls).toEqual(['&lt;1%', '&lt;1%', '100%'])
      expect(sum(ls)).toBe(100)
    })

    it('equal shares show equal percents when the leftover can go elsewhere, and a zero share stays 0%', () => {
      expect(labelsOf([0.205, 0.205, 0.295, 0.295])).toEqual(['21%', '21%', '29%', '29%'])
      expect(labelsOf([0.205, 0.295, 0.295, 0.205])).toEqual(['21%', '29%', '29%', '21%'])
      expect(labelsOf([0, 0.5, 0.5])).toEqual(['0%', '50%', '50%'])
      expect(labelsOf([0.25, 0.25, 0.25, 0.25])).toEqual(['25%', '25%', '25%', '25%'])
    })

    it('exactly equal shares that cannot split evenly give the extra points to the earlier rows (stable), still summing to 100', () => {
      const ls = labelsOf([1 / 3, 1 / 3, 1 / 3])
      expect(ls).toEqual(['34%', '33%', '33%'])
      expect(sum(ls)).toBe(100)
      expect(labelsOf([0.125, 0.125, 0.125, 0.125, 0.5])).toEqual(['13%', '13%', '12%', '12%', '50%'])
    })
  })

  it('a project name that is too long gets an ellipsis, and its title always has the full path or name', () => {
    expect(WORKLOG_CSS).toMatch(/\.wl-pname\s*\{[^}]*text-overflow:\s*ellipsis/)
    const { call } = renderers()
    const html = call('renderWorklogInsights', insights({ byProject: [{ project: { key: 'cursor:no-workspace', name: 'cursor (no workspace)', path: '' }, activeMs: MIN, share: 1, activeDays: 1 }] }), { project: null })
    expect(html).toContain('title="cursor (no workspace)"')
  })
})

describe('heatmap semantics', () => {
  it('is one labelled image with non-interactive cells (no row or gridcell roles)', () => {
    const { call } = renderers()
    const html = call('renderWorklogInsights', insights(), { project: null })
    expect(html).toContain('role="img"')
    expect(html).toMatch(/role="img" aria-label="Wall-clock active time per day, last 26 weeks: 1 active day/)
    expect(html).not.toContain('role="row"')
    expect(html).not.toContain('role="gridcell"')
    expect(html).not.toContain('role="grid"')
    expect(count(html, 'class="wl-hm"')).toBe(182)
    expect(html).toContain('title="d181: 1h 10m"')
  })
})

describe('stable focus ids', () => {
  it('Hide buttons, project buttons, the checkbox, unhide, back and forget carry data-focus', () => {
    const { call } = renderers(['/old/gone'])
    const day = call('renderWorklogDay', dayPayload({ unattributedCount: 1, hiddenCount: 0, hiddenKeys: [] }), {})
    expect(day).toContain('data-focus="hide:/fx/proj-a"')
    expect(day).toContain('data-focus="unattributed"')
    expect(day).toContain('data-focus="unhide"')
    expect(day).toContain('data-focus="forget"')
    const ins = call('renderWorklogInsights', insights(), { project: null })
    expect(ins).toContain('data-focus="project:/fx/proj-a"')
    const back = call('renderWorklogInsights', insights({ project: { project: pa, activeMs: MIN, activeDays: 1, daily: [], tasks: [] } }), { project: pa.key })
    expect(back).toContain('data-focus="all-projects"')
  })
})
