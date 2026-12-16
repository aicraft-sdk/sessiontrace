import { describe, it, expect } from 'vitest'
import { UI_JS } from './web-js-ui.js'
import vm from 'node:vm'
import { JS } from './web-js.js'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'
import { WORKLOG_WEEK_JS } from './web-js-worklog-week.js'

// Task 6.5: recap sentence with a quiet "recap" label when ready; otherwise the top 3 task titles
// with "recap pending" / "recap unavailable". Server strings are escaped; a pending recap keeps the page polling.
const MIN = 60_000
const WEEK_DATES = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04']
const dayStart = (i: number) => new Date(2026, 8, 28 + i).getTime()

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

function renderers() {
  const ctx = vm.createContext({
    escapeHtml, EXTRA_VIEWS: {}, STATE: {}, render() {}, console, document: {}, fetch: () => Promise.reject(new Error('no fetch')),
    localStorage: { getItem: () => null, setItem() {} }, encodeURIComponent, decodeURIComponent, URLSearchParams, setTimeout: () => 0, clearTimeout() {},
  })
  vm.runInContext(UI_JS + WORKLOG_JS + WORKLOG_DAY_JS + WORKLOG_WEEK_JS, ctx)
  return (fn: string, ...args: unknown[]): string => {
    ;(ctx as Record<string, unknown>).__args = args
    return vm.runInContext(`${fn}(...__args)`, ctx) as string
  }
}

const pa = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
const pb = { key: '/fx/proj-b', name: 'proj-b', path: '/fx/proj-b' }
const sources = { claude: { found: true, sessions: 2 }, cursor: { found: true }, report: { found: false, reason: 'none' } }
const diagnostics = { sources, excludedProjects: 0, logProblems: [], indexing: { done: true, percent: 100 } }

const task = (title: string, lastTs: number, project = pa) => ({ id: `t-${title}`, kind: 'derived', title, titleKind: 'ai-title', status: 'Done', project, sources: ['claude'], firstTs: 1, lastTs })

type Recap = Record<string, unknown>
function dayWith(recaps: Array<[typeof pa, Recap, ReturnType<typeof task>[]]>) {
  return {
    date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: dayStart(2), dayEnd: dayStart(3), activeMs: 60 * MIN, wallActiveMs: 60 * MIN,
    projects: recaps.map(([project, recap, tasks]) => ({ project, activeMs: 30 * MIN, sessions: [], tasks, recap })),
    hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics, generatedAt: 'x',
  }
}

describe('day recaps', () => {
  it('ready: the sentence with a quiet recap label, escaped', () => {
    const html = renderers()('renderWorklogDay', dayWith([[pa, { status: 'ready', text: 'Fixed <b>login</b> & more.', cli: 'claude' }, [task('Fix login', 5)]]]), {})
    expect(html).toContain('<span class="wl-recap-text">Fixed &lt;b&gt;login&lt;/b&gt; &amp; more.</span>')
    expect(html).toContain('<span class="wl-recap-tag">recap</span>')
    expect(html).not.toContain('<b>login</b>')
    expect(html).not.toContain('recap pending')
  })

  it('pending: the top 3 task titles, newest first, comma-joined, with "recap pending"', () => {
    const tasks = [task('Old one', 1), task('Newest', 40), task('Second', 30), task('Third', 20)]
    const html = renderers()('renderWorklogDay', dayWith([[pa, { status: 'pending' }, tasks]]), {})
    // The recap line itself (the task list below it still lists every task).
    expect(/<span class="wl-recap-titles">([^<]*)<\/span>/.exec(html)?.[1]).toBe('Newest, Second, Third')
    expect(html).toContain('<span class="wl-recap-tag">recap pending</span>')
  })

  it('unavailable and failed: the titles with "recap unavailable" and the reason as a tooltip, escaped', () => {
    const r = renderers()
    const un = r('renderWorklogDay', dayWith([[pa, { status: 'unavailable', reason: 'no <claude> on PATH' }, [task('<i>Title</i>', 5)]]]), {})
    expect(un).toContain('&lt;i&gt;Title&lt;/i&gt;')
    expect(un).toContain('recap unavailable')
    expect(un).toContain('title="no &lt;claude&gt; on PATH"')
    const failed = r('renderWorklogDay', dayWith([[pa, { status: 'failed', reason: 'recap CLI failed' }, [task('Fix login', 5)]]]), {})
    expect(failed).toContain('recap unavailable')
  })

  it('none (today): no recap block at all', () => {
    const html = renderers()('renderWorklogDay', dayWith([[pa, { status: 'none' }, [task('Fix login', 5)]]]), {})
    expect(html).not.toContain('wl-recap')
  })

  it('one recap line per project, each under its own project name', () => {
    const html = renderers()('renderWorklogDay', dayWith([
      [pa, { status: 'ready', text: 'A did things.', cli: 'claude' }, [task('t1', 5)]],
      [pb, { status: 'pending' }, [task('t2', 5, pb)]],
    ]), {})
    expect(html.split('class="wl-recap"').length - 1).toBe(2)
    expect(html.indexOf('proj-a</span>')).toBeLessThan(html.indexOf('A did things.'))
  })
})

describe('week recaps', () => {
  function weekWith(recap: Recap | undefined) {
    const days = WEEK_DATES.map((date, i) => ({ date, dayStart: dayStart(i), dayEnd: dayStart(i + 1), activeMs: 0, wallActiveMs: 0, sessions: [] as unknown[] }))
    days[2] = { ...days[2]!, activeMs: 60 * MIN, wallActiveMs: 60 * MIN, sessions: [{ projectKey: pa.key, start: dayStart(2) + 9 * 60 * MIN, end: dayStart(2) + 10 * 60 * MIN }], ...(recap ? { recap } : {}) } as typeof days[number]
    return {
      start: '2026-09-28', end: '2026-10-04', timeZone: 'Europe/Madrid', activeMs: 60 * MIN, wallActiveMs: 60 * MIN, days,
      totals: [{ project: pa, activeMs: 60 * MIN, share: 1 }], shipped: [], hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics, generatedAt: 'x',
    }
  }

  it('ready row: the joined sentence with the recap label, escaped', () => {
    const html = renderers()('renderWorklogWeek', weekWith({ status: 'ready', text: 'Shipped <x> stuff.', titles: ['T'] }), {})
    expect(html).toContain('<span class="wl-recap-text">Shipped &lt;x&gt; stuff.</span>')
    expect(html).toContain('<span class="wl-recap-tag">recap</span>')
  })

  it('pending and unavailable rows: the titles with their labels', () => {
    const r = renderers()
    const pending = r('renderWorklogWeek', weekWith({ status: 'pending', titles: ['One', 'Two'] }), {})
    expect(pending).toContain('One, Two')
    expect(pending).toContain('recap pending')
    const un = r('renderWorklogWeek', weekWith({ status: 'unavailable', reason: 'no cli', titles: ['One'] }), {})
    expect(un).toContain('recap unavailable')
  })

  it('none or absent: no recap line', () => {
    const r = renderers()
    expect(r('renderWorklogWeek', weekWith({ status: 'none' }), {})).not.toContain('wl-recap')
    expect(r('renderWorklogWeek', weekWith(undefined), {})).not.toContain('wl-recap')
  })
})

describe('polling while a recap is pending', () => {
  function boot(respond: (url: string) => unknown) {
    const calls: string[] = []
    const el = () => ({
      innerHTML: '', textContent: '', disabled: false, value: '', dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], remove() {},
    })
    const els = new Map<string, ReturnType<typeof el>>()
    const getEl = (id: string) => { let e = els.get(id); if (!e) { e = el(); els.set(id, e) } return e }
    const ctx = vm.createContext({
      location: { hash: '#/worklog' },
      document: { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, getElementById: getEl, createElement: el, body: { appendChild() {} } },
      window: { addEventListener() {} },
      fetch: async (url: string) => { calls.push(url); const body = await respond(url); return { ok: true, json: async () => body } },
      setTimeout: () => 0, clearTimeout() {}, console: { ...console, error() {}, warn() {} },
      URLSearchParams, encodeURIComponent, decodeURIComponent, localStorage: { getItem: () => null },
    })
    vm.runInContext(JS, ctx)
    vm.runInContext('readHash()', ctx)
    return { calls, poll: () => vm.runInContext('loadAndRender(true)', ctx) as Promise<void>, load: () => vm.runInContext('loadAndRender()', ctx) as Promise<void> }
  }
  const isDay = (u: string) => u.includes('/api/worklog/day.json')

  it('a pending recap is refetched on every poll while the status stamp is unchanged, and polling stops once it is ready', async () => {
    let recap: Recap = { status: 'pending' }
    const { calls, poll, load } = boot((u) => (u.includes('status.json') ? { stamp: 'S' } : dayWith([[pa, recap, [task('Fix login', 5)]]])))
    await load()
    expect(calls.filter(isDay)).toHaveLength(1)
    await poll()
    await poll()
    expect(calls.filter(isDay)).toHaveLength(3)
    recap = { status: 'ready', text: 'Done.', cli: 'claude' }
    await poll()
    expect(calls.filter(isDay)).toHaveLength(4)
    await poll()
    await poll()
    expect(calls.filter(isDay)).toHaveLength(4)
  })

  it('unavailable, failed and none recaps do not keep the page polling', async () => {
    for (const recap of [{ status: 'unavailable', reason: 'r' }, { status: 'failed', reason: 'r' }, { status: 'none' }]) {
      const { calls, poll, load } = boot((u) => (u.includes('status.json') ? { stamp: 'S' } : dayWith([[pa, recap, [task('Fix login', 5)]]])))
      await load()
      await poll() // the first poll after a load takes the stamp baseline
      const base = calls.filter(isDay).length
      await poll()
      await poll()
      expect(calls.filter(isDay), JSON.stringify(recap)).toHaveLength(base)
    }
  })
})
