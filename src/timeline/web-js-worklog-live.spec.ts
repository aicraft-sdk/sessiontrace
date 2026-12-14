import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { JS } from './web-js.js'

// Live behavior of the work log view in a vm with a small fake DOM: a partial page keeps refetching until it is
// complete, hide/unhide keeps the page on screen while it reloads, out-of-order responses never win, and a poll
// re-render keeps the keyboard focus (and is skipped when nothing changed).
const MIN = 60_000
const pa = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
const pb = { key: '/fx/proj-b', name: 'proj-b', path: '/fx/proj-b' }
const diag = (indexing = { done: true, percent: 100 }) => ({
  sources: { claude: { found: true }, cursor: { found: true }, report: { found: false, reason: 'none' } }, excludedProjects: 0, logProblems: [], indexing,
})
const day = (over: Record<string, unknown> = {}, projects = [pa]) => ({
  date: '2026-09-30', timeZone: 'Europe/Madrid', dayStart: new Date(2026, 8, 30).getTime(), dayEnd: new Date(2026, 9, 1).getTime(), activeMs: 60 * MIN, wallActiveMs: 60 * MIN,
  projects: projects.map((p) => ({ project: p, activeMs: 60 * MIN, recap: { status: 'none' }, sessions: [{ projectKey: p.key, start: new Date(2026, 8, 30, 9).getTime(), end: new Date(2026, 8, 30, 10).getTime(), points: 2 }], tasks: [] })),
  hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diag(), generatedAt: '', ...over,
})
const week = () => ({
  start: '2026-09-28', end: '2026-10-04', timeZone: 'Europe/Madrid', activeMs: 0, wallActiveMs: 0, days: [], totals: [], shipped: [],
  hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diag(), generatedAt: '',
})
const insights = () => ({
  range: '30', from: '2026-09-02', to: '2026-10-01', timeZone: 'Europe/Madrid', totalActiveMs: 0, wallActiveMs: 0, byProject: [], heatmap: [],
  hiddenCount: 0, unattributedCount: 0, partial: false, diagnostics: diag(), generatedAt: '',
})

interface Node { focusId: string | null; id: string | null; focus(): void; getAttribute(n: string): string | null }

function boot(respond: (url: string) => Promise<unknown> | unknown, hash = '#/worklog/day/2026-09-30') {
  const calls: string[] = []
  const state = { active: null as Node | null, sets: { content: 0, extra: 0 }, store: {} as Record<string, string> }
  function container(key: 'content' | 'extra') {
    let html = ''
    let nodes: Node[] = []
    return {
      nodes: () => nodes,
      el: {
        get innerHTML() { return html },
        set innerHTML(v: string) {
          html = v
          state.sets[key]++
          const next: Node[] = []
          for (const m of v.matchAll(/<[a-z]+\b[^>]*>/g)) {
            const f = /data-focus="([^"]*)"/.exec(m[0])
            const i = /\bid="([^"]*)"/.exec(m[0])
            if (!f && !i) continue
            const node: Node = { focusId: f ? f[1]! : null, id: i ? i[1]! : null, focus() { state.active = node }, getAttribute(n) { return n === 'data-focus' ? this.focusId : n === 'id' ? this.id : null } }
            next.push(node)
          }
          nodes = next
          if (state.active && !next.includes(state.active)) state.active = null // a removed element loses focus
        },
        textContent: '', dataset: {}, style: {}, disabled: false, value: '', classList: { toggle() {}, add() {}, remove() {} },
        addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], remove() {}, contains: (n: Node) => nodes.includes(n),
      },
    }
  }
  const content = container('content')
  const extra = container('extra')
  const plain = new Map<string, Record<string, unknown>>()
  const other = (id: string) => {
    let e = plain.get(id)
    if (!e) { e = { innerHTML: '', textContent: '', disabled: false, value: '', dataset: {}, style: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], remove() {}, focus() {} }; plain.set(id, e) }
    return e
  }
  const all = (): Node[] => [...content.nodes(), ...extra.nodes()]
  const sandbox: Record<string, unknown> = {
    location: { hash },
    document: {
      get activeElement() { return state.active },
      addEventListener() {},
      querySelectorAll: (sel: string) => (sel === '[data-focus]' ? all().filter((n) => n.focusId !== null) : []),
      querySelector: () => null,
      getElementById: (id: string) => (id === 'content' ? content.el : id === 'topbar-extra' ? extra.el : all().find((n) => n.id === id) ?? other(id)),
      createElement: () => other('x'), body: { appendChild() {} },
    },
    window: { addEventListener() {} },
    fetch: async (url: string) => {
      calls.push(url)
      const body = await respond(url)
      return { ok: true, status: 200, json: async () => body }
    },
    setTimeout: () => 0, clearTimeout() {}, console: { ...console, error() {}, warn() {} },
    URLSearchParams, encodeURIComponent, decodeURIComponent,
    localStorage: { getItem: (k: string) => state.store[k] ?? null, setItem: (k: string, v: string) => { state.store[k] = v } },
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(JS, ctx)
  vm.runInContext('readHash()', ctx)
  const run = (code: string) => vm.runInContext(code, ctx)
  return {
    run, calls, state, html: () => content.el.innerHTML as string, nodes: () => content.nodes(),
    poll: () => run('loadAndRender(true)') as Promise<void>, load: () => run('loadAndRender()') as Promise<void>,
  }
}

const isStatus = (u: string) => u.includes('/api/worklog/status.json')
const isDay = (u: string) => u.includes('/api/worklog/day.json')

describe('a partial page refetches until it is complete', () => {
  it('keeps refetching while partial even when the status stamp does not move, then stops once complete', async () => {
    let partial = true
    const { calls, poll, load, html } = boot((u) => (isStatus(u) ? { stamp: 'A' } : day({ partial })))
    await load()
    expect(html()).toContain('still indexing older days')
    await poll() // no baseline yet: records the stamp and reloads
    const base = calls.filter(isDay).length
    await poll()
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 2) // same stamp, but the page is partial
    partial = false
    await poll() // the refetch that completes the page
    expect(html()).not.toContain('still indexing')
    const done = calls.filter(isDay).length
    await poll()
    await poll()
    expect(calls.filter(isDay)).toHaveLength(done)
  })

  it('an unfinished background index (indexing.done false) counts as partial too', async () => {
    let indexing = { done: false, percent: 40 }
    const { calls, poll, load, html } = boot((u) => (isStatus(u) ? { stamp: 'A' } : day({ diagnostics: diag(indexing) })))
    await load()
    await poll()
    const base = calls.filter(isDay).length
    await poll()
    expect(calls.filter(isDay)).toHaveLength(base + 1)
    expect(html()).toContain('indexing 40%')
    indexing = { done: true, percent: 100 }
    await poll()
    expect(html()).not.toContain('indexing')
  })

  it('a foreground load drops the stamp baseline, so the next poll re-checks even with an unchanged stamp', async () => {
    const { calls, poll, load } = boot((u) => (isStatus(u) ? { stamp: 'A' } : day()))
    await load()
    await poll()
    await poll()
    const settled = calls.filter(isDay).length
    await load() // navigation-like foreground load
    const afterLoad = calls.filter(isDay).length
    expect(afterLoad).toBe(settled + 1)
    await poll()
    expect(calls.filter(isDay)).toHaveLength(afterLoad + 1)
  })
})

describe('hide and unhide keep the page on screen', () => {
  it('shows the previous payload with an updating marker while the new one loads, never the spinner', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => { release = r })
    let hiddenFetches = 0
    const { run, html, load } = boot(async (u) => {
      if (u.includes('hidden=')) { hiddenFetches++; await gate; return day({ hiddenCount: 1 }, [pb]) }
      return day({}, [pa, pb])
    })
    await load()
    expect(html()).toContain('proj-a')
    const pending = run('worklogHideAt(0)') as Promise<void>
    await new Promise((r) => setTimeout(r, 5))
    expect(hiddenFetches).toBe(1)
    expect(html()).toContain('proj-a') // still the old page
    expect(html()).toContain('updating')
    expect(html()).not.toContain('Loading')
    release()
    await pending
    expect(html()).not.toContain('updating')
    expect(html()).toContain('proj-b')
    expect(html()).not.toContain('title="/fx/proj-a"')
  })
})

describe('fast navigation', () => {
  it('ignores a superseded response that arrives late and keeps WL.loading for the latest request only', async () => {
    const releases: Record<string, () => void> = {}
    const gate = (name: string) => new Promise<void>((r) => { releases[name] = r })
    const { run, html } = boot(async (u) => {
      if (u.includes('week.json')) { await gate('week'); return week() }
      if (u.includes('insights.json')) { await gate('insights'); return insights() }
      return day()
    })
    const first = run("worklogGo('week')") as Promise<void>
    await new Promise((r) => setTimeout(r, 5))
    const second = run("worklogGo('insights')") as Promise<void>
    await new Promise((r) => setTimeout(r, 5))
    releases['insights']!()
    await second
    releases['week']!() // the older request finishes last
    await first
    expect(run('WL.page')).toBe('insights')
    expect(html()).toContain('Time by project')
    expect(html()).not.toContain('Previous week')
    expect(run('WL.loading')).toBe(false)
    expect(run('WL.error')).toBe(null)
  })

  it('an error of a superseded request is not shown', async () => {
    const releases: Record<string, (fail?: boolean) => void> = {}
    const gate = (name: string) => new Promise<void>((resolve, reject) => { releases[name] = (fail) => (fail ? reject(new Error('late failure')) : resolve()) })
    const { run } = boot(async (u) => {
      if (u.includes('week.json')) { await gate('week'); return week() }
      if (u.includes('insights.json')) return insights()
      return day()
    })
    const first = run("worklogGo('week')") as Promise<void>
    await new Promise((r) => setTimeout(r, 5))
    await (run("worklogGo('insights')") as Promise<void>)
    releases['week']!(true)
    await first
    expect(run('WL.error')).toBe(null)
  })
})

describe('poll re-render and keyboard focus', () => {
  it('skips the re-render when nothing visible changed, and keeps focus across one that does', async () => {
    let stamp = 'A'
    let minutes = 60
    const { poll, load, state, nodes, html } = boot((u) => (isStatus(u) ? { stamp } : day({ activeMs: minutes * MIN, generatedAt: String(Math.random()) })))
    await load()
    await poll()
    const hide = nodes().find((n) => n.focusId === 'hide:/fx/proj-a')
    expect(hide).toBeDefined()
    hide!.focus()
    const before = state.sets.content
    stamp = 'B' // the stamp moved, the payload is the same apart from generatedAt
    await poll()
    expect(state.sets.content).toBe(before)
    expect(state.active).toBe(hide!)
    stamp = 'C'
    minutes = 75
    await poll()
    expect(state.sets.content).toBe(before + 1)
    expect(html()).toContain('1h 15m')
    expect(state.active?.getAttribute('data-focus')).toBe('hide:/fx/proj-a')
  })

  it('keeps focus on a stepper and on the tabs, which live outside the page body', async () => {
    let minutes = 60
    let stamp = 'A'
    const { poll, load, state, nodes } = boot((u) => (isStatus(u) ? { stamp } : day({ activeMs: minutes * MIN })))
    await load()
    await poll()
    const next = nodes().find((n) => n.id === 'wl-next')
    expect(next).toBeDefined()
    next!.focus()
    stamp = 'B'
    minutes = 90
    await poll()
    expect(state.active?.getAttribute('id')).toBe('wl-next')
  })
})
