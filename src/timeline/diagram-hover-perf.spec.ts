// Hover and overlays on a long session's diagram must not touch every node: highlight lights only the hovered node's
// family, clearing undoes only that, and the anomaly overlay finds nodes through an index built once per render.
// A small fake DOM counts how many elements each call touches and how often the whole SVG is scanned.
import { describe, it, expect, vi, afterEach } from 'vitest'
import vm from 'node:vm'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TIMELINE_CONTROLS_JS } from './web-js-timeline-controls.js'
import { TIMELINE_ANOMALIES_JS } from './anomalies.js'
import { sessionCostData } from './server-cost.js'

class FakeEl {
  tag: string
  dataset: Record<string, string> = {}
  classes = new Set<string>()
  children: FakeEl[] = []
  parent: FakeEl | null = null
  attrs: Record<string, string> = {}
  touched = 0
  textContent = ''
  classList = {
    add: (...c: string[]) => { this.touched++; for (const x of c) this.classes.add(x) },
    remove: (...c: string[]) => { this.touched++; for (const x of c) this.classes.delete(x) },
    contains: (c: string) => this.classes.has(c),
    toggle: (c: string, on?: boolean) => { this.touched++; if (on ?? !this.classes.has(c)) this.classes.add(c); else this.classes.delete(c) },
  }
  constructor(tag: string) { this.tag = tag }
  appendChild(c: FakeEl) { c.parent = this; this.children.push(c); return c }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this) }
  setAttribute(k: string, v: string) { if (k === 'class') for (const c of v.split(' ')) this.classes.add(c); else this.attrs[k] = v }
  getAttribute(k: string) { return this.attrs[k] ?? null }
  closest(sel: string): FakeEl | null {
    let e: FakeEl | null = this
    while (e) { if (sel === 'g.gnode' && e.tag === 'g' && e.classes.has('gnode')) return e; e = e.parent }
    return null
  }
  all(): FakeEl[] { return this.children.flatMap((c) => [c, ...c.all()]) }
  querySelector(sel: string) { return sel === 'rect' ? this.children.find((c) => c.tag === 'rect') ?? null : null }
}

class FakeSvg extends FakeEl {
  scans = 0
  constructor() { super('svg') }
  querySelectorAll(sel: string) {
    this.scans++
    if (sel === 'g.gnode') return this.all().filter((e) => e.tag === 'g' && e.classes.has('gnode'))
    if (sel === 'path.gedge') return this.all().filter((e) => e.tag === 'path')
    if (sel === '.anomaly-badge') return this.all().filter((e) => e.classes.has('anomaly-badge'))
    return []
  }
}

function diagram(n: number) {
  const svg = new FakeSvg()
  const nodes: Array<{ nodeId: string; parent?: unknown; children: unknown[] }> = []
  for (let i = 0; i < n; i++) {
    const g = new FakeEl('g'); g.classes.add('gnode'); g.dataset['uuid'] = `tu-t${i}`
    const rect = new FakeEl('rect'); rect.attrs = { x: '0', y: String(i * 40), width: '200' }; g.appendChild(rect)
    svg.appendChild(g)
    nodes.push({ nodeId: `tu-t${i}`, children: [] })
    if (i > 0) {
      const p = new FakeEl('path'); p.dataset['from'] = `tu-t${i - 1}`; p.dataset['to'] = `tu-t${i}`; svg.appendChild(p)
      nodes[i]!.parent = nodes[i - 1]; nodes[i - 1]!.children.push(nodes[i])
    }
  }
  return { svg, byId: new Map(nodes.map((x) => [x.nodeId, x])) }
}

function load(n: number) {
  const { svg, byId } = diagram(n)
  const ctx = vm.createContext({
    WeakMap, Map, Set, String, parseFloat, console,
    document: { getElementById: (id: string) => (id === 'diagram-svg' ? svg : null), createElementNS: (_: string, tag: string) => new FakeEl(tag), querySelector: () => null },
    GRAPH_DATA: { byId },
  })
  vm.runInContext(TIMELINE_ANOMALIES_JS + '\n' + TIMELINE_CONTROLS_JS + '\nthis.api = { setHighlight, clearHighlight, applyAnomalyOverlay, setAnomalies: (m) => { ANOMALY_MAP = m } }', ctx)
  return { svg, api: (ctx as unknown as { api: Record<string, (...a: unknown[]) => void> }).api }
}

const touchedTotal = (svg: FakeSvg) => svg.all().reduce((s, e) => s + e.touched, 0)

describe('diagram hover on a long session', () => {
  it('lights only the hovered family and dims the rest with one class on the svg', () => {
    const { svg, api } = load(3000)
    api.setHighlight('tu-t100')
    const hot = svg.all().filter((e) => e.classes.has('hot')).map((e) => e.dataset['uuid'] ?? `${e.dataset['from']}>${e.dataset['to']}`)
    expect(hot.sort()).toEqual(['tu-t100', 'tu-t101', 'tu-t99', 'tu-t99>tu-t100', 'tu-t100>tu-t101'].sort())
    expect(svg.classes.has('highlighting')).toBe(true)

    const before = touchedTotal(svg)
    const scans = svg.scans
    for (let i = 0; i < 50; i++) { api.setHighlight(`tu-t${200 + i}`); api.clearHighlight() }
    // A handful of elements per hover, never the 6000 nodes and edges; no further whole-SVG scans after the index.
    expect(touchedTotal(svg) - before).toBeLessThan(50 * 12)
    expect(svg.scans).toBe(scans)
    expect(svg.classes.has('highlighting')).toBe(false)
    expect(svg.all().some((e) => e.classes.has('hot'))).toBe(false)
  })

  it('applies anomaly badges through the index and re-applies by undoing only its own marks', () => {
    const { svg, api } = load(3000)
    api.setAnomalies(new Map([['t5', [{ severity: 'error' }]], ['t7', [{ severity: 'warn' }, { severity: 'info' }]], ['missing', [{ severity: 'info' }]]]))
    api.applyAnomalyOverlay()
    const g5 = svg.all().find((e) => e.dataset['uuid'] === 'tu-t5')!
    expect(g5.classes.has('anomaly-error')).toBe(true)
    expect(svg.all().filter((e) => e.classes.has('anomaly-badge'))).toHaveLength(2)
    const scans = svg.scans
    const before = touchedTotal(svg)
    api.setAnomalies(new Map([['t9', [{ severity: 'info' }]]]))
    api.applyAnomalyOverlay()
    expect(svg.scans).toBe(scans)
    expect(touchedTotal(svg) - before).toBeLessThan(10)
    expect(g5.classes.has('anomaly-error')).toBe(false)
    expect(svg.all().filter((e) => e.classes.has('anomaly-badge'))).toHaveLength(1)
  })
})

describe('session cost data shared by the cost, anomalies and ROI requests', () => {
  let home = ''
  afterEach(() => { vi.unstubAllEnvs(); if (home) rmSync(home, { recursive: true, force: true }) })
  it('reads a session once for requests that arrive together, and again after the window', async () => {
    // An empty scanner result falls back to the index: keep it, and the transcript lookup, inside a temp HOME.
    home = mkdtempSync(join(tmpdir(), 'st-share-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
    vi.stubEnv('TOKENTRACKER_INDEX_DB', join(home, 'index.sqlite'))
    let reads = 0
    const scanner = { timeline: async () => { reads++; return [] } }
    let t = 1_000_000
    const now = () => t
    await Promise.all([sessionCostData('s1', scanner, undefined, now), sessionCostData('s1', scanner, undefined, now), sessionCostData('s1', scanner, undefined, now)])
    expect(reads).toBe(1)
    t += 10_000
    await sessionCostData('s1', scanner, undefined, now)
    expect(reads).toBe(2)
  })
})
