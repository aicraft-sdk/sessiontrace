import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { UI_JS, UI_CSS } from './web-js-ui.js'
import { JS } from './web-js.js'
import { HTML } from './web-html.js'
import { escapeHtml } from '../__fixtures__/craftflow-web/render-kit.js'

function ui(extra: Record<string, unknown> = {}) {
  const ctx = vm.createContext({ escapeHtml, ...extra })
  vm.runInContext(UI_JS, ctx)
  return (code: string, vars: Record<string, unknown> = {}): any => { // eslint-disable-line @typescript-eslint/no-explicit-any
    Object.assign(ctx, vars)
    return vm.runInContext(code, ctx)
  }
}

describe('shared dashboard widgets', () => {
  it('ships in the page bundle and the page styles, ASCII only with no template placeholders', () => {
    expect(JS).toContain('function uiStatRow(')
    expect(HTML).toContain('.ui-bar-row')
    expect(/^[\x00-\x7f]*$/.test(UI_JS + UI_CSS)).toBe(true)
    expect(UI_JS.includes('`') || UI_JS.includes('${')).toBe(false)
  })

  it('a stat row never leaves one card alone on a line', () => {
    const run = ui()
    const cols = (n: number) => /--ui-cols:(\d+)/.exec(run('uiStatRow(Array(' + n + ').fill("<i></i>"))'))![1]
    expect(cols(8)).toBe('4')
    expect(cols(6)).toBe('3')
    expect(cols(5)).toBe('5')
    expect(cols(7)).toBe('4')
    expect(cols(9)).toBe('3')
  })

  it('escapes text arguments and keeps html arguments as given', () => {
    const run = ui()
    const stat = run('uiStat({ label: "<b>", value: "<i>", hint: "a\\"b" })') as string
    expect(stat).toContain('<h3>&lt;b&gt;</h3>')
    expect(stat).toContain('<div class="big">&lt;i&gt;</div>')
    expect(stat).toContain('title="a&quot;b"')
    const bars = run('uiBars([{ label: "<x>", value: 4 }, { label: "y", html: "<code>y</code>", value: 2, display: "2s" }])') as string
    expect(bars).toContain('&lt;x&gt;')
    expect(bars).toContain('<code>y</code>')
    expect(bars).toContain('width:100%')
    expect(bars).toContain('width:50%')
    expect(bars).toContain('<div class="ui-bar-value">2s</div>')
  })

  it('tables limit rows, render an empty row, and pass row attributes', () => {
    const run = ui()
    const cols = '[{ label: "n", render: r => String(r) }, { label: "v", align: "right", render: r => "x" }]'
    const t = run('uiTable(' + cols + ', [1,2,3], { limit: 2, rowAttrs: (r, i) => "data-i=\\"" + i + "\\"" })') as string
    expect(t.split('<tr data-i=').length - 1).toBe(2)
    expect(t).toContain('<th class="right">v</th>')
    expect(run('uiTable(' + cols + ', [], { empty: "none" })')).toContain('<td class="ui-empty-cell" colspan="2">none</td>')
  })

  it('"See all" shows only when rows are hidden', () => {
    const run = ui()
    expect(run('uiSeeAll(8, "#/x")')).toBe('')
    expect(run('uiSeeAll(9, "#/x")')).toContain('See all (9)')
    expect(run('uiSeeAll(3, "#/x", 2)')).toContain('href="#/x"')
  })
})

describe('full-list pages behind "See all"', () => {
  const def = `({ key: 'k', title: 'Things', backHref: '#/x', backLabel: 'X', text: r => r.n,
    rows: Array.from({ length: 30 }, (_, i) => ({ n: 'item' + i, v: i })),
    cols: [{ label: 'name', render: r => r.n, sort: r => r.n }, { label: 'value', align: 'right', render: r => String(r.v), sort: r => r.v }] })`

  it('shows 25 rows a page with a pager, a filter box and sortable headers', () => {
    const run = ui()
    const html = run('uiListPage(' + def + ')') as string
    expect(html.split('<tr>').length - 2).toBe(25) // minus the header row
    expect(html).toContain('Page 1 of 2')
    expect(html).toContain('id="ui-list-filter"')
    expect(html).toContain('onclick="uiListSort(1)"')
    expect(html).toContain('30 rows')
    expect(html).toContain('href="#/x"')
  })

  it('sorts by a column (descending first, then ascending) and filters by text', () => {
    const run = ui({ render: () => {} })
    run('uiListPage(' + def + '); uiListSort(1)')
    let html = run('uiListPage(' + def + ')') as string
    expect(html.indexOf('>29<')).toBeLessThan(html.indexOf('>28<'))
    expect(html).toContain('value \\u2193'.replace('\\u2193', '↓'))
    run('uiListSort(1)')
    html = run('uiListPage(' + def + ')') as string
    expect(html.indexOf('>0<')).toBeLessThan(html.indexOf('>1<'))
    run('uiListFilter("item2")')
    html = run('uiListPage(' + def + ')') as string
    expect(html).toContain('11 of 30 rows') // item2, item20..item29
    expect(html).not.toContain('class="pagination"')
  })

  it('a missing list says so instead of throwing', () => {
    expect(ui()('uiListPage(undefined)')).toContain('This list is not available.')
  })
})

describe('Workflows tab', () => {
  it('ships in the bundle and registers its view', () => {
    expect(JS).toContain('EXTRA_VIEWS.workflows')
    expect(JS).toContain("'/api/workflows.json?period='")
  })
})

describe('search view', () => {
  it('ships in the page and the sidebar, ASCII only', async () => {
    const { SEARCH_JS, SEARCH_CSS } = await import('./web-js-search.js')
    expect(JS).toContain('EXTRA_VIEWS.search')
    expect(HTML).toContain('id="search-box"')
    expect(HTML).toContain('.sr-hit')
    expect(/^[\x00-\x7f]*$/.test(SEARCH_JS)).toBe(true)
    expect(SEARCH_JS.includes('`') || SEARCH_JS.includes('${')).toBe(false)
  })

  it('shows 8 sessions with a See all link and escapes snippets', async () => {
    const { SEARCH_JS } = await import('./web-js-search.js')
    const ctx = vm.createContext({ escapeHtml, STATE: { period: 'week', provider: 'all' }, EXTRA_VIEWS: {}, document: { getElementById: () => null },
      shortSession: (s: string) => s.slice(-8), shortProject: (p: string) => p, fmtDate: (d: string) => d, scopeLabel: () => '7 days' })
    vm.runInContext(UI_JS + SEARCH_JS, ctx)
    const rows = Array.from({ length: 11 }, (_, i) => ({ sessionId: 'sess-' + i, provider: 'claude', projectId: 'p', cwd: '/p', firstTs: 't', lastTs: 't', matches: 1, hits: [{ ts: 't', kind: 'prompt', text: '<script>x</script>' }] }))
    ctx.D = { sessions: rows, candidates: 11, scanned: 11, truncated: false }
    vm.runInContext('SR.q = "foo"', ctx)
    const html = vm.runInContext('srRenderPage(D)', ctx) as string
    expect(html).toContain('See all (11)')
    expect(html.match(/<tr>/g)).toHaveLength(9) // 8 rows and the header
    expect(html).not.toContain('<script>x')
    expect(html).toContain('href="#/search/list?q=foo&amp;period=week')
  })
})

describe('compare view', () => {
  it('ships in the page and renders both sessions with short lists', async () => {
    const { COMPARE_JS } = await import('./web-js-compare.js')
    expect(JS).toContain('EXTRA_VIEWS.compare')
    expect(HTML).toContain('.cmp-head')
    expect(/^[\x00-\x7f]*$/.test(COMPARE_JS)).toBe(true)
    expect(COMPARE_JS.includes('`') || COMPARE_JS.includes('${')).toBe(false)
    const ctx = vm.createContext({ escapeHtml, EXTRA_VIEWS: {}, shortSession: (s: string) => s, shortProject: (p: string) => p,
      fmtCost: (n: number) => '$' + n.toFixed(2), fmtTokens: (n: number) => String(n), fmtDuration: (n: number) => n + 'ms', location: { hash: '' } })
    vm.runInContext(UI_JS + COMPARE_JS, ctx)
    const stats = (id: string, cost: number, tools: Record<string, { calls: number; errors: number }>) => ({ sessionId: id, provider: 'claude', project: '/p', costUSD: cost, costSource: 'transcript', tokensIn: 1, tokensOut: 1, durationMs: 10, prompts: 1, toolCalls: 2, errors: 0, compactions: 0, subagents: 0, apiErrors: 0, tools, anomalies: {} })
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => ['T' + i, { calls: 1, errors: 0 }]))
    ctx.D = { a: stats('sa', 2, many), b: stats('sb', 1, {}), steps: { shared: 0, onlyA: 1, onlyB: 0 }, sequence: [] }
    vm.runInContext('CMP.a = "sa"; CMP.b = "sb"', ctx)
    const html = vm.runInContext('cmpRenderPage(D)', ctx) as string
    expect(html).toContain('See all (11)')
    expect(html).toContain('cmp-good') // B cost is lower
    expect(html).toContain('#/compare/list/tools?a=sa&amp;b=sb')
    const second = vm.runInContext('(function(){ const el = { textContent: "" }; cmpPick(el, "x"); const first = el.textContent; cmpPick(null, "y"); return [first, location.hash] })()', ctx) as string[]
    expect(second[0]).toMatch(/Picked/)
    expect(second[1]).toBe('#/compare?a=x&b=y')
  })
})
