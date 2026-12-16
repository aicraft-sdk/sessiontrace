// Fixes from the Mac app live test (2026-12-16): the cost overlay keeps its data across modes, "fit" never shows the
// empty middle of a very wide diagram, long MCP names fit their node, and the list view shows each tool call once.
import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { TIMELINE_COST_JS } from './cost-attribution.js'
import { TIMELINE_CONTROLS_JS } from './web-js-timeline-controls.js'
import { TIMELINE_JS } from './web-js-timeline.js'

describe('cost overlay modes', () => {
  it('cycling off → dim → heat keeps the loaded costs and the panel', () => {
    let panelHtml = 'loaded panel'
    const ctx: Record<string, unknown> = {
      document: {
        getElementById: (id: string) => (id === 'cost-panel' ? { set innerHTML(v: string) { panelHtml = v }, get innerHTML() { return panelHtml }, querySelectorAll: () => [] } : null),
      },
      escapeHtml: (s: unknown) => String(s),
    }
    vm.createContext(ctx)
    vm.runInContext(TIMELINE_COST_JS + `
      COST_MAP.set('a', { costUSD: 1 }); COST_MAX_USD = 1
      cycleCostMode(); this.__m1 = COST_OVERLAY_MODE; this.__size1 = COST_MAP.size
      cycleCostMode(); this.__m2 = COST_OVERLAY_MODE; this.__size2 = COST_MAP.size`, ctx)
    expect([ctx['__m1'], ctx['__m2']]).toEqual(['dim', 'heat'])
    expect(ctx['__size1']).toBe(1)
    expect(ctx['__size2']).toBe(1)
    expect(panelHtml).toBe('loaded panel')
  })
})

describe('fit', () => {
  function fit(baseW: number, baseH: number) {
    const svg = { dataset: { baseW: String(baseW), baseH: String(baseH) }, querySelector: () => null }
    const canvas = { clientWidth: 1000, clientHeight: 600 }
    const ctx: Record<string, unknown> = { GRAPH_VIEW: { tx: 0, ty: 0, scale: 1 }, document: { getElementById: () => null }, scheduleCull: () => {} }
    vm.createContext(ctx)
    vm.runInContext(TIMELINE_CONTROLS_JS + '\nthis.__fit = fitView', ctx)
    ;(ctx['__fit'] as (s: unknown, c: unknown) => void)(svg, canvas)
    return ctx['GRAPH_VIEW'] as { tx: number; ty: number; scale: number }
  }

  it('centres a diagram that fits', () => {
    const v = fit(500, 300)
    expect(v.scale).toBe(1)
    expect(v.tx).toBe(250)
  })

  it('starts a diagram too wide for the 10% floor at its left edge', () => {
    const v = fit(200_000, 30_000)
    expect(v.scale).toBe(0.1)
    expect(v.tx).toBe(20)
  })
})

describe('timeline text', () => {
  const ctx: Record<string, unknown> = {}
  vm.createContext(ctx)
  vm.runInContext(TIMELINE_JS + '\nthis.__short = shortToolName; this.__fit = fitNodeText', ctx)
  const short = ctx['__short'] as (s: string) => string
  const fitText = ctx['__fit'] as (s: string, n: number) => string

  it('shortens MCP tool names and cuts what does not fit', () => {
    expect(short('mcp__claude_ai_Atlassian__searchJiraIssuesUsingJql')).toBe('Atlassian: searchJiraIssuesUsingJql')
    expect(short('mcp__github__get_pr')).toBe('github: get_pr')
    expect(short('Bash')).toBe('Bash')
    expect(fitText('Atlassian: searchJiraIssuesUsingJql', 24)).toBe('Atlassian: searchJiraIs…')
    expect(fitText('Read', 24)).toBe('Read')
  })

  it('lists a tool call once and dates rows of a session over several days', () => {
    const c: Record<string, unknown> = {
      escapeHtml: (s: unknown) => String(s), colorFor: () => '#fff', summarize: (e: { s?: string }) => e.s || '',
      fmtTime: () => 'TIME', fmtDate: () => 'DATE',
    }
    vm.createContext(c)
    vm.runInContext(TIMELINE_JS + '\nthis.__list = renderSessionListView', c)
    const list = c['__list'] as (e: unknown[]) => string
    const html = list([
      { ts: '2026-12-09T10:00:00Z', hookType: 'PreToolUse', toolName: 'Bash', toolUseId: 't1', s: 'pre' },
      { ts: '2026-12-09T10:00:01Z', hookType: 'PostToolUse', toolName: 'Bash', toolUseId: 't1', s: 'post' },
      { ts: '2026-12-15T10:00:00Z', hookType: 'Stop', s: 'stop' },
    ])
    expect(html).not.toContain('>pre<')
    expect(html).toContain('>post<')
    expect(html).toContain('DATE')
    expect(html).toContain('2 steps, newest first.')
  })
})

describe('smooth canvas on long sessions', () => {
  it('heat marks costed steps without a filter, and nothing is filtered while dragging', async () => {
    const { CSS } = await import('./web-css.js')
    const hot = CSS.slice(CSS.indexOf('.gnode.cost-hot rect'))
    expect(hot.slice(0, hot.indexOf('}'))).not.toContain('filter')
    expect(CSS).toContain('.diagram-canvas.canvas-mode.panning .gnode rect { filter: none !important; }')
  })

  it('moves the diagram once per frame while dragging or scrolling, and scroll pans unless pinching', () => {
    const move = TIMELINE_CONTROLS_JS.slice(TIMELINE_CONTROLS_JS.indexOf("window.addEventListener('mousemove'"))
    expect(move.slice(0, 600)).toContain('requestAnimationFrame')
    const wheel = TIMELINE_CONTROLS_JS.slice(TIMELINE_CONTROLS_JS.indexOf("canvas.addEventListener('wheel'"))
    expect(wheel.slice(0, 1400)).toContain('if (ev.ctrlKey || ev.metaKey)')
    expect(wheel.slice(0, 1400)).toContain('GRAPH_VIEW.ty -=')
    expect(wheel.slice(0, 1400)).toContain('requestAnimationFrame(flush)')
  })
})
