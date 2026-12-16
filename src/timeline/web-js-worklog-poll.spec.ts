import { describe, it, expect } from 'vitest'
import { UI_JS } from './web-js-ui.js'
import vm from 'node:vm'
import { JS } from './web-js.js'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'

// Task 3.3 / 3.5: background polls compare the cheap status.json stamp and only
// re-fetch the day when it changed; the day view shows a slim indexing note.

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

const day = (indexing = { done: true, percent: 100 }) => ({
  date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: 0, dayEnd: 86_400_000, activeMs: 0, projects: [], hiddenCount: 0, generatedAt: '',
  diagnostics: { sources: { claude: { found: true }, cursor: { found: true }, report: { found: false, reason: 'none' } }, excludedProjects: 0, logProblems: [], indexing },
})

interface FakeEl { innerHTML: string; textContent: string; [k: string]: unknown }

function boot(respond: (url: string) => Promise<unknown> | unknown, state: { hidden: string[] } = { hidden: [] }) {
  const calls: string[] = []
  const el = (): FakeEl => ({
    innerHTML: '', textContent: '', disabled: false, value: '', dataset: {}, style: {},
    classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], remove() {},
  })
  const els = new Map<string, FakeEl>()
  const getEl = (id: string) => { let e = els.get(id); if (!e) { e = el(); els.set(id, e) } return e }
  const sandbox: Record<string, unknown> = {
    location: { hash: '#/worklog' },
    document: { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, getElementById: getEl, createElement: el, body: { appendChild() {} } },
    window: { addEventListener() {} },
    fetch: async (url: string) => {
      calls.push(url)
      const body = await respond(url)
      return { ok: true, json: async () => body }
    },
    setTimeout: () => 0, clearTimeout() {}, console: { ...console, error() {}, warn() {} },
    URLSearchParams, encodeURIComponent, decodeURIComponent, localStorage: { getItem: (k: string) => (k === 'tt.worklog.hidden' ? JSON.stringify(state.hidden) : null) },
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(JS, ctx)
  vm.runInContext('readHash()', ctx)
  return { ctx, calls, poll: () => vm.runInContext('loadAndRender(true)', ctx) as Promise<void>, load: () => vm.runInContext('loadAndRender()', ctx) as Promise<void>, getEl }
}

const isStatus = (u: string) => u.includes('/api/worklog/status.json')
const isDay = (u: string) => u.includes('/api/worklog/day.json')

describe('work log polling by change stamp', () => {
  it('poll compares stamp (the script fetches status.json and reads its stamp)', () => {
    expect(WORKLOG_JS).toContain('/api/worklog/status.json')
    expect(WORKLOG_JS).toMatch(/\.stamp/)
    expect(() => new vm.Script(WORKLOG_JS + WORKLOG_DAY_JS)).not.toThrow()
  })

  it('an unchanged stamp does not refetch the day; a changed stamp does', async () => {
    let stamp = 'A'
    const { calls, poll, load } = boot((u) => (isStatus(u) ? { stamp } : day()))
    await load()
    expect(calls.filter(isDay)).toHaveLength(1)
    expect(calls.filter(isStatus)).toHaveLength(0)

    await poll() // first poll has no baseline: it records the stamp and reloads once
    expect(calls.filter(isStatus)).toHaveLength(1)
    expect(calls.filter(isDay)).toHaveLength(2)

    await poll() // same stamp: status only
    await poll()
    expect(calls.filter(isStatus)).toHaveLength(3)
    expect(calls.filter(isDay)).toHaveLength(2)

    stamp = 'B'
    await poll()
    expect(calls.filter(isDay)).toHaveLength(3)
    await poll()
    expect(calls.filter(isDay)).toHaveLength(3)
  })

  it('a status.json failure or a payload without a stamp falls back to reloading the day', async () => {
    let broken: 'throw' | 'nostamp' | null = null
    const { calls, poll, load } = boot((u) => {
      if (!isStatus(u)) return day()
      if (broken === 'throw') throw new Error('status down')
      return broken === 'nostamp' ? { sources: {} } : { stamp: 'A' }
    })
    await load()
    await poll()
    await poll()
    const base = calls.filter(isDay).length
    broken = 'throw'
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 1)
    broken = 'nostamp'
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 2)
  })

  it('a poll whose day URL moved on (hidden list edited, midnight) reloads even with an unchanged stamp', async () => {
    const state = { hidden: [] as string[] }
    const { calls, poll, load } = boot((u) => (isStatus(u) ? { stamp: 'A' } : day()), state)
    await load()
    await poll()
    await poll()
    expect(calls.filter(isDay)).toHaveLength(2)
    state.hidden = ['/fx/proj-b']
    await poll()
    const days = calls.filter(isDay)
    expect(days).toHaveLength(3)
    expect(days[2]).toContain('hidden=%2Ffx%2Fproj-b')
    await poll()
    expect(calls.filter(isDay)).toHaveLength(3)
  })
})

describe('a day whose recaps wait for settled data (Phase 3)', () => {
  const waiting = { status: 'unavailable', reason: 'waiting for older history to finish loading' }
  const withRecap = (over: Record<string, unknown>) => ({
    ...day(),
    ...over,
    projects: [{ project: { key: 'k', name: 'n', path: '/p' }, activeMs: 60_000, sessions: [], tasks: [], recap: waiting }],
  })

  it('a partial page with the waiting reason keeps polling; a settled page with no pending recap stops', async () => {
    let body: unknown = withRecap({ partial: true })
    const { calls, poll, load } = boot((u) => (isStatus(u) ? { stamp: 'A' } : body))
    await load()
    await poll() // no baseline: records the stamp and reloads once
    const base = calls.filter(isDay).length
    // Same stamp, still partial: every poll refetches (nothing in the stamp moves when the recap gate opens).
    await poll()
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 2)
    // Settled (not partial, indexing done) with only the waiting reason left: the page stops refetching.
    body = withRecap({ partial: false })
    await poll()
    const settled = calls.filter(isDay).length
    await poll()
    await poll()
    expect(calls.filter(isDay)).toHaveLength(settled)
  })

  it('indexing not done keeps polling even when the day is not partial', async () => {
    const { calls, poll, load } = boot((u) => (isStatus(u) ? { stamp: 'A' } : withRecap({ partial: false, diagnostics: { ...day().diagnostics, indexing: { done: false, percent: 50 } } })))
    await load()
    await poll()
    const base = calls.filter(isDay).length
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 1)
  })
})

describe('a failing status.json does not storm day.json', () => {
  it('after a failed status only the first poll (and then one per 30 s) refetches the day', async () => {
    let failing = false
    const { ctx, calls, poll, load } = boot((u) => {
      if (!isStatus(u)) return day()
      if (failing) throw new Error('status down')
      return { stamp: 'A' }
    })
    const clock = { ms: 1_000_000 }
    Object.assign(ctx, { __clock: clock })
    vm.runInContext('WL.now = () => __clock.ms', ctx)
    await load()
    await poll()
    await poll()
    const base = calls.filter(isDay).length
    failing = true
    await poll() // first failure: reload once
    expect(calls.filter(isDay)).toHaveLength(base + 1)
    for (let i = 0; i < 5; i++) { clock.ms += 5000; await poll() }
    expect(calls.filter(isDay)).toHaveLength(base + 1) // 25 s of failures: no more day fetches
    clock.ms += 6000 // 31 s since the first failure
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 2)
    failing = false
    await poll() // status healthy again: baseline unknown, one refetch, then quiet
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 3)
  })
})

describe('indexing note', () => {
  const ctx = vm.createContext({ escapeHtml, EXTRA_VIEWS: {}, STATE: {}, render() {}, console, localStorage: undefined, document: {}, fetch: () => Promise.reject(new Error('no fetch')) })
  vm.runInContext(UI_JS + WORKLOG_JS + WORKLOG_DAY_JS, ctx)
  const render = (data: unknown): string => {
    ;(ctx as Record<string, unknown>)['__d'] = data
    return vm.runInContext('renderWorklogDay(__d)', ctx) as string
  }

  it('shows a slim "indexing n%" note while the index is still being built', () => {
    expect(render(day({ done: false, percent: 42 }))).toContain('indexing 42%')
    expect(render({ ...day({ done: false, percent: 7 }), projects: [{ project: { key: 'k', name: 'n', path: '/p' }, activeMs: 60_000, sessions: [{ projectKey: 'k', start: 0, end: 60_000, points: 1 }], tasks: [], recap: { status: 'none' } }] })).toContain('indexing 7%')
  })

  it('shows no note once indexing is done, and never trusts the percent as markup', () => {
    expect(render(day())).not.toContain('indexing')
    expect(render(day({ done: false, percent: '<img src=x onerror=alert(1)>' as unknown as number }))).not.toContain('<img')
  })
})
