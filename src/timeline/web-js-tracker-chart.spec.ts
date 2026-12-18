import { describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { TRACKER_JS } from './web-js-tracker.js'
import { TRACKER_CHART_JS } from './web-js-tracker-chart.js'
import { UI_JS } from './web-js-ui.js'
import { escapeHtml } from '../__fixtures__/craftflow-web/render-kit.js'

// The cost chart, executed in a vm with the shell globals stubbed.

type Day = { date: string; cost: number; estimatedCost: number; calls: number; byModel?: Record<string, number>; byProject?: Record<string, number>; byProvider?: Record<string, number> }

function boot(state: Record<string, unknown> = {}) {
  const calls: string[] = []
  const ctx = vm.createContext({
    escapeHtml,
    STATE: { period: 'week', provider: 'all', chartGroup: 'total', chartBucket: 'day', chartCumulative: true, trackerSessionsRange: null, ...state },
    fmtCost: (n: number) => '$' + n.toFixed(2),
    shortProject: (p: string) => p,
    render: () => { calls.push('render') },
    gotoTrackerSessions: () => { calls.push('goto') },
    trackerQuery: () => '',
    TRACKER_DATA: null,
  })
  vm.runInContext(UI_JS + TRACKER_JS + TRACKER_CHART_JS, ctx)
  const c = ctx as Record<string, unknown>
  const run = (expr: string, data?: unknown) => { c['__d'] = data; return vm.runInContext(expr, ctx) }
  return { ctx, calls, chart: (daily: Day[]) => run('renderCostChart(__d)', daily) as string, run }
}

const day = (date: string, cost: number, extra: Partial<Day> = {}): Day => ({ date, cost, estimatedCost: 0, calls: 3, ...extra })

describe('cost chart', () => {
  it('says so when there is no daily data', () => {
    expect(boot().chart([])).toContain('no daily data')
  })

  it('draws one clickable bar per day with a cost tooltip, plus a cumulative line', () => {
    const html = boot().chart([day('2026-12-01', 1), day('2026-12-02', 3)])
    expect((html.match(/class="chart-bar"/g) ?? []).length).toBe(2)
    expect(html).toContain('2026-12-02: $3.00 / 3 calls')
    expect(html).toContain('<polyline')
    expect(html).toContain('$4.00 over 2 days')
  })

  it('hatches the estimated part of a bar and says so in the tooltip', () => {
    const html = boot().chart([day('2026-12-01', 2, { estimatedCost: 0.5 })])
    expect(html).toContain('fill="url(#est-hatch)"')
    expect(html).toContain('\u2248$0.50 estimated')
  })

  it('weekly buckets fold days into Monday-start weeks', () => {
    const html = boot({ chartBucket: 'week' }).chart([day('2026-12-01', 1), day('2026-12-06', 1), day('2026-12-07', 5)])
    expect((html.match(/class="chart-bar"/g) ?? []).length).toBe(2)
    expect(html).toContain('Week of 2026-11-30: $2.00')
    expect(html).toContain('Week of 2026-12-07: $5.00')
  })

  it('splits by model, keeping the top six and folding the rest into other', () => {
    const by: Record<string, number> = {}
    for (let i = 0; i < 8; i++) by['m' + i] = 8 - i
    const html = boot({ chartGroup: 'model' }).chart([day('2026-12-01', 36, { byModel: by })])
    expect(html).toContain('>m0<')
    expect(html).toContain('>other<')
    expect(html).not.toContain('>m7<')
  })

  it('escapes names from the data', () => {
    const html = boot({ chartGroup: 'project' }).chart([day('2026-12-01', 1, { byProject: { '<img src=x>': 1 } })])
    expect(html).not.toContain('<img src=x>')
    expect(html).toContain('&lt;img src=x&gt;')
  })

  it('projects the month end only for the month period', () => {
    const { run } = boot()
    const daily = [day('2026-12-01', 10), day('2026-12-02', 10)]
    const now = '(new Date("2026-12-10T12:00:00Z"))'
    expect(run(`chartProjection(__d, "week", ${now})`, daily)).toBeNull()
    const p = run(`chartProjection(__d, "month", ${now})`, daily) as { sofar: number; projected: number }
    expect(p.sofar).toBe(20)
    expect(p.projected).toBeCloseTo((20 / 10) * 31)
    expect(run('chartProjection(__d, "month", new Date("2026-12-01T12:00:00Z"))', daily)).toBeNull()
  })

  it('a click on a bar opens the sessions list for that range; bad dates are ignored', () => {
    const t = boot()
    t.run('chartOpenRange("2026-12-01", "2026-12-07")')
    expect(t.calls).toEqual(['goto'])
    expect(t.run('STATE.trackerSessionsRange.from')).toBe('2026-12-01')
    t.run('chartOpenRange("x", "y")')
    expect(t.calls).toEqual(['goto'])
  })

  it('the sessions filter keeps sessions that overlap the range', () => {
    const t = boot({ trackerSessionsRange: { from: '2026-12-02', to: '2026-12-03' } })
    const rows = [
      { id: 'a', firstTs: '2026-12-01T10:00:00Z', lastTs: '2026-12-01T11:00:00Z' },
      { id: 'b', firstTs: '2026-12-01T23:00:00Z', lastTs: '2026-12-02T01:00:00Z' },
      { id: 'c', firstTs: '2026-12-04T00:00:00Z', lastTs: '2026-12-04T01:00:00Z' },
    ]
    expect((t.run('chartRangeFilter(__d)', rows) as Array<{ id: string }>).map(r => r.id)).toEqual(['b'])
  })
})
