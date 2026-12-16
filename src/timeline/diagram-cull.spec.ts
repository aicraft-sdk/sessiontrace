// A long session's diagram keeps every node as markup and puts only those near the view into the page; a pan within
// the drawn margin redraws nothing, and a redraw puts the highlight and overlays back. Opening a node whose output the
// timeline cut loads the session's full outputs once.
import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { TIMELINE_CULL_JS } from './web-js-timeline-cull.js'

function harness(fetchImpl?: (url: string) => Promise<unknown>) {
  let draws = 0
  let html = ''
  const layer = { set innerHTML(v: string) { draws++; html = v }, get innerHTML() { return html } }
  const svg = { querySelector: (s: string) => (s === 'g.cull' ? layer : null) }
  const canvas = { clientWidth: 1000, clientHeight: 500 }
  const calls = { highlight: [] as string[], filters: 0, anomalies: 0, shown: [] as unknown[], fetched: [] as string[] }
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => (id === 'diagram-svg' ? svg : id === 'diagram-canvas' ? canvas : null) },
    GRAPH_VIEW: { tx: 0, ty: 0, scale: 1 },
    DIAGRAM_INDEX: new WeakMap(),
    HIGHLIT: [], HIGHLIT_UUID: null as string | null,
    setHighlight: (u: string) => calls.highlight.push(u),
    applyFilters: () => { calls.filters++ },
    applyAnomalyOverlay: () => { calls.anomalies++ },
    showDetails: (n: unknown) => calls.shown.push(n),
    STATE: { selectedSession: 's1' },
    sessionEventsUrl: (sid: string, preview: boolean) => '/api/timeline.json?' + (preview ? 'outputs=preview&' : '') + 'session=' + sid,
    fetch: (url: string) => { calls.fetched.push(url); return fetchImpl ? fetchImpl(url) : Promise.reject(new Error('no fetch')) },
    console: { warn: () => {} },
  }
  vm.createContext(ctx)
  // 200 nodes in a row, 300 px apart: the view (1000 px) plus a view's margin each side covers about 10 of them.
  const items = Array.from({ length: 200 }, (_, i) => ({ x0: i * 300, y0: 0, x1: i * 300 + 240, y1: 40, html: `<g data-uuid="n${i}"></g>` }))
  vm.runInContext(TIMELINE_CULL_JS + '\nDIAGRAM_ITEMS = ' + JSON.stringify(items) + '\nthis.__cull = cullDiagram; this.__full = showDetailsWhenFull; this.__setDetails = (n) => { DETAILS_NODE = n }', ctx)
  const drawn = () => (html.match(/data-uuid="n\d+"/g) ?? []).map((m) => m.slice(11, -1))
  return { ctx, calls, drawn, draws: () => draws, cull: ctx['__cull'] as (f: boolean) => void, full: ctx['__full'] as (n: object) => void, setDetails: ctx['__setDetails'] as (n: object | null) => void }
}

describe('diagram culling', () => {
  it('draws only the nodes near the view', () => {
    const h = harness()
    h.cull(true)
    expect(h.drawn()).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6'])
  })

  it('redraws nothing while the view stays inside the drawn area, and redraws once it leaves', () => {
    const h = harness()
    h.cull(true)
    const view = h.ctx['GRAPH_VIEW'] as { tx: number }
    view.tx = -900; h.cull(false)
    expect(h.draws()).toBe(1)
    view.tx = -20000; h.cull(false)
    expect(h.draws()).toBe(2)
    expect(h.drawn()).toContain('n70')
    expect(h.drawn()).not.toContain('n0')
  })

  it('puts the highlight and overlays back after a redraw', () => {
    const h = harness()
    h.ctx['HIGHLIT_UUID'] = 'n3'
    h.cull(true)
    expect(h.calls.highlight).toEqual(['n3'])
    expect(h.calls.filters).toBe(1)
    expect(h.calls.anomalies).toBe(1)
  })
})

describe('full outputs on open', () => {
  const events = [
    { hookType: 'PostToolUse', toolUseId: 'a', toolOutput: 'A'.repeat(4000) },
    { hookType: 'PostToolUse', toolUseId: 'b', toolOutput: 'B'.repeat(4000) },
  ]
  const ok = async () => ({ ok: true, json: async () => events })

  it('fills an opened node, shows it again, and fetches the session once', async () => {
    const h = harness(ok)
    const a = { toolUseId: 'a', resultPreview: 'A'.repeat(300), resultTrimmed: true }
    const b = { toolUseId: 'b', resultPreview: 'B'.repeat(300), resultTrimmed: true }
    h.setDetails(a); h.full(a)
    h.full(b)
    await new Promise((r) => setTimeout(r, 0))
    expect(a.resultPreview).toHaveLength(4000)
    expect(a.resultTrimmed).toBe(false)
    expect(b.resultPreview).toHaveLength(4000)
    expect(h.calls.shown).toEqual([a]) // b was not the open node
    expect(h.calls.fetched).toEqual(['/api/timeline.json?session=s1'])
  })

  it('does nothing for a node that was not cut, and tries again after a failed load', async () => {
    let fail = true
    const h = harness(async () => (fail ? { ok: false, status: 500 } : { ok: true, json: async () => events }))
    h.full({ toolUseId: 'a', resultPreview: 'x' })
    expect(h.calls.fetched).toHaveLength(0)
    const a = { toolUseId: 'a', resultPreview: 'A', resultTrimmed: true }
    h.full(a)
    await new Promise((r) => setTimeout(r, 0))
    expect(a.resultTrimmed).toBe(true)
    fail = false
    h.full(a)
    await new Promise((r) => setTimeout(r, 0))
    expect(a.resultTrimmed).toBe(false)
    expect(h.calls.fetched).toHaveLength(2)
  })

  it('shows the open node again when its full output fails to load, without fetching in a loop', async () => {
    const h = harness(async () => ({ ok: false, status: 503 }))
    const a: Record<string, unknown> = { toolUseId: 'a', resultPreview: 'A', resultTrimmed: true }
    // The real showDetails asks for the full output again; the redraw after a failure must not fetch.
    h.ctx['showDetails'] = (n: object) => { h.calls.shown.push(n); h.full(n) }
    h.setDetails(a); h.full(a)
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
    expect(a.resultLoadFailed).toBe(true)
    expect(h.calls.shown).toEqual([a])
    expect(h.calls.fetched).toHaveLength(1)
  })
})
