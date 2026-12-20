import { describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { TIMELINE_STEPS_JS } from './web-js-timeline-steps.js'
import { escapeHtml } from '../__fixtures__/craftflow-web/render-kit.js'

// The step helpers, executed in a vm with the diagram globals stubbed.

type Node = { nodeId: string; ts: string; synthetic?: string }

function boot(nodes: Node[], costs: Record<string, number>) {
  const calls: string[] = []
  const ctx = vm.createContext({
    escapeHtml,
    fmtCost: (n: number) => '$' + n.toFixed(2),
    GRAPH_DATA: { nodes },
    COST_MAP: new Map(Object.entries(costs).map(([k, v]) => [k, { costUSD: v }])),
    HIGHLIT_UUID: null as string | null,
    STATE: { selectedSession: 's1' },
    setHighlight: (id: string) => { calls.push('hl:' + id); (ctx as Record<string, unknown>)['HIGHLIT_UUID'] = id },
    showDetails: (n: Node) => { calls.push('details:' + n.nodeId) },
    centreNode: (id: string) => { calls.push('centre:' + id) },
    document: { querySelector: () => null, getElementById: () => null },
    window: {},
  })
  vm.runInContext(TIMELINE_STEPS_JS, ctx)
  const run = (expr: string) => vm.runInContext(expr, ctx)
  return { calls, run }
}

const n = (id: string, ts: string, synthetic?: string): Node => ({ nodeId: id, ts, ...(synthetic ? { synthetic } : {}) })

describe('timeline steps', () => {
  const nodes = [
    n('synthetic-1', '2026-12-18T10:00:00Z', 'main-agent'),
    n('tu-b', '2026-12-18T10:00:02Z'),
    n('tu-a', '2026-12-18T10:00:01Z'),
    n('tu-c', '2026-12-18T10:00:03Z'),
    n('prompt-1', '2026-12-18T10:00:03Z'),
  ]
  const costs = { a: 1, b: 4, c: 2 }

  it('lists real steps in time order, dropping synthetic roots and keeping ties in diagram order', () => {
    expect((boot(nodes, costs).run('stepList(GRAPH_DATA)') as Node[]).map((x) => x.nodeId)).toEqual(['tu-a', 'tu-b', 'tu-c', 'prompt-1'])
  })

  it('builds the running total and finds the costliest step', () => {
    const t = boot(nodes, costs)
    const s = t.run('stepSeries(stepList(GRAPH_DATA), stepCostOf)') as { costs: number[]; cumulative: number[]; total: number; costliest: number }
    expect(s.costs).toEqual([1, 4, 2, 0])
    expect(s.cumulative).toEqual([1, 5, 7, 7])
    expect(s.total).toBe(7)
    expect(s.costliest).toBe(1)
  })

  it('has no costliest step when nothing has a cost', () => {
    const s = boot(nodes, {}).run('stepSeries(stepList(GRAPH_DATA), stepCostOf)') as { total: number; costliest: number }
    expect(s.total).toBe(0)
    expect(s.costliest).toBe(-1)
  })

  it('jump to the costliest step highlights, opens and centres it', () => {
    const t = boot(nodes, costs)
    t.run('jumpToCostliest()')
    expect(t.calls.slice(0, 3)).toEqual(['hl:tu-b', 'details:tu-b', 'centre:tu-b'])
  })

  it('j and k step from the highlighted node and stop at the ends', () => {
    const t = boot(nodes, costs)
    t.run('stepBy(+1)')           // nothing selected: the first step
    expect(t.calls[0]).toBe('hl:tu-a')
    t.run('stepBy(+1)')
    expect(t.calls.filter((c) => c.startsWith('hl:')).pop()).toBe('hl:tu-b')
    t.run('stepBy(-1); stepBy(-1); stepBy(-1)')
    expect(t.calls.filter((c) => c.startsWith('hl:')).pop()).toBe('hl:tu-a')
    t.run('goStep(99)')
    expect(t.calls.filter((c) => c.startsWith('hl:')).pop()).toBe('hl:prompt-1')
  })

  it('k with nothing selected starts at the last step', () => {
    const t = boot(nodes, costs)
    t.run('stepBy(-1)')
    expect(t.calls[0]).toBe('hl:prompt-1')
  })
})
