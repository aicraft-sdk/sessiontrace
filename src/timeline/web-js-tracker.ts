// Tracker-side render functions, extracted into their own module so
// the main web-js bundle stays under the AGENTS.md 500-LOC cap.
// All identifiers (STATE, fmtCost, escapeHtml, etc.) are looked up
// at runtime in the global scope established by web-js.ts when both
// strings are concatenated and emitted as a single <script> block.
export const TRACKER_JS = String.raw`
// Cursor diagnostic banner. /api/tracker.json carries an optional providerDiagnostics: the full diagnostic for
// the cursor filter (missing or broken database, with a CTA to the setup page) and, for the all filter, only a
// reason the Cursor part of the page may be missing or old: loading (first parse running in the background),
// parse-failed, busy, cannot-open or schema-mismatch. One escaped line, shown under any provider filter.
function renderCursorDiagnosticBanner(diag) {
  if (!diag) return ''
  if (diag.reason === 'ok') return ''
  const cta = (diag.reason === 'sqlite-unavailable' || diag.reason === 'db-missing')
    ? ' <a href="#/setup">Open setup page →</a>'
    : ''
  const msg = diag.message ? escapeHtml(diag.message) : 'Cursor data is unavailable.'
  const heading = diag.reason === 'loading' ? 'Cursor is loading' : 'Cursor provider issue'
  return '<div class="diagnostic-banner">'
    + '<strong>' + heading + '</strong> &mdash; ' + msg
    + cta
    + '</div>'
}

// A cost that is wholly or partly estimated (Cursor without exact token counts or in Auto mode, cursor-agent) gets a
// leading ≈ and a tooltip saying how much of it is estimated. Same text as the CLI (format.ts estimateNote).
const ESTIMATE_WHY = 'Cursor usage without exact token counts, or in Auto mode (priced as Sonnet)'
function fmtCostEst(n, est) {
  if (!(est > 0)) return fmtCost(n)
  return '<span class="est" title="' + escapeHtml(fmtCost(est) + ' of this is estimated: ' + ESTIMATE_WHY) + '">≈' + fmtCost(n) + '</span>'
}
function estSub(est) {
  return est > 0 ? '<div class="sub est" title="' + escapeHtml(ESTIMATE_WHY) + '">≈' + fmtCost(est) + ' estimated</div>' : ''
}
function renderTracker() {
  const d = TRACKER_DATA
  if (!d) return '<div class="spinner">Loading…</div>'
  const ov = d.overview || {}
  // Computed before the early return so the empty state shows it too (any provider filter).
  const diagBanner = renderCursorDiagnosticBanner(d.providerDiagnostics)
  const projects = (d.projects || []).slice(0, UI_LIST_LIMIT)
  const models = (d.models || []).slice(0, UI_LIST_LIMIT)
  const tools = (d.tools || []).slice(0, UI_LIST_LIMIT)
  const mcp = (d.mcpServers || []).slice(0, UI_LIST_LIMIT)
  const bash = (d.shellCommands || []).slice(0, UI_LIST_LIMIT)
  const cats = (d.activities || []).slice(0, UI_LIST_LIMIT)
  const daily = d.daily || []
  STATE.trackerSessionsRange = null
  const top = (d.topSessions || []).slice(0, 5)
  if (!ov.calls && !projects.length) {
    const emptyHint = diagBanner
      || (STATE.provider === 'cursor'
        ? 'No cursor sessions found. Run <code>TOKENTRACKER_VERBOSE=1 sessiontrace report</code> to see whether the cursor provider is loading correctly.'
        : '')
    return diagBanner + '<div class="empty">No data for <b>' + escapeHtml(STATE.provider) + '</b> in <b>' + escapeHtml(d.period || STATE.period) + '</b>. ' +
      (emptyHint
        ? ''
        : 'Try widening the period or selecting a different provider.') +
      '</div>'
  }
  const maxProjectCost = Math.max(...projects.map(p => p.cost || 0), 0.0001)
  const maxModelCost   = Math.max(...models.map(m => m.cost || 0), 0.0001)
  const toolBars = tools.map(t => ({ label: t.name, value: t.calls || 0, color: colorFor(t.name) }))
  const mcpBars = mcp.map(m => ({ label: m.name, value: m.calls || 0, color: 'var(--c-Mcp)' }))
  const bashBars = bash.map(b => ({ label: (b.name || b.command || '').slice(0, 40), html: '<code>' + escapeHtml((b.name || b.command || '').slice(0, 40)) + '</code>', value: b.calls || 0 }))
  const tk = ov.tokens || {}
  return ''
    + diagBanner
    + '<div class="grid">'
    + uiStat({ span: 3, label: 'Total Cost', tone: 'gold', valueHtml: fmtCostEst(ov.cost, ov.estimatedCost), sub: (ov.calls || 0) + ' API calls', extraHtml: estSub(ov.estimatedCost) })
    + uiStat({ span: 3, label: 'Sessions', value: String(ov.sessions || 0), sub: (ov.cacheHitPercent || 0).toFixed(1) + '% cache hit' })
    + uiStat({ span: 3, label: 'Tokens', value: fmtTokens((tk.input || 0) + (tk.output || 0)), sub: 'in: ' + fmtTokens(tk.input) + '  ·  out: ' + fmtTokens(tk.output) })
    + uiStat({ span: 3, label: 'Cache', value: fmtTokens(tk.cacheRead), sub: 'writes: ' + fmtTokens(tk.cacheWrite) })
    + uiPanel({ span: 8, title: 'Cost over time', html: renderCostChart(daily) })
    + uiPanel({ span: 4, title: 'Top Sessions', actionHtml: '<a href="#/tracker/sessions' + trackerQuery() + '" class="ui-see-all accent">see all →</a>',
        html: uiTable([
          { cls: 'nowrap', render: s => '<span title="' + escapeHtml((s.date || '').slice(0, 10)) + '">' + escapeHtml((s.date || '').slice(5, 10)) + '</span>' },
          { render: s => escapeHtml(shortProject(s.project)) },
          { align: 'right', cls: 'gold', render: s => fmtCostEst(s.cost, s.estimatedCost) },
        ], top, { head: false, empty: 'no sessions', rowAttrs: s => 'class="row-link" data-session="' + escapeHtml(s.sessionId || '') + '"' }) })
    + uiPanel({ span: 6, title: 'Projects', actionHtml: trackerSeeAll(d, 'projects'), html: uiTable([
        { label: 'name', render: p => bar(p.cost, maxProjectCost) + ' ' + escapeHtml(shortProject(p.name)) },
        { label: 'cost', align: 'right', cls: 'gold', render: p => fmtCostEst(p.cost, p.estimatedCost) },
        { label: 'calls', align: 'right', render: p => String(p.calls || 0) },
        { label: 'sessions', align: 'right', render: p => String(p.sessions || 0) },
      ], projects, { empty: 'no projects' }) })
    + uiPanel({ span: 6, title: 'Models', actionHtml: trackerSeeAll(d, 'models'), html: uiTable([
        { label: 'model', render: m => bar(m.cost, maxModelCost) + ' ' + escapeHtml(m.name) },
        { label: 'cost', align: 'right', cls: 'gold', render: m => fmtCostEst(m.cost, m.estimatedCost) },
        { label: 'calls', align: 'right', render: m => String(m.calls || 0) },
        { label: 'in/out', align: 'right', render: m => fmtTokens(m.inputTokens) + ' / ' + fmtTokens(m.outputTokens) },
      ], models, { empty: 'no models' }) })
    + uiPanel({ span: 4, title: 'Core Tools', actionHtml: trackerSeeAll(d, 'tools'), html: uiBars(toolBars, { empty: 'no tool calls' }) })
    + uiPanel({ span: 4, title: 'MCP Servers', actionHtml: trackerSeeAll(d, 'mcp'), html: uiBars(mcpBars, { empty: 'no MCP usage' }) })
    + uiPanel({ span: 4, title: 'Bash Commands', actionHtml: trackerSeeAll(d, 'bash'), html: uiBars(bashBars, { empty: 'no bash' }) })
    + uiPanel({ span: 12, title: 'Categories', actionHtml: trackerSeeAll(d, 'categories'), html: uiTable([
        { label: 'category', render: c => escapeHtml(c.category || c.name) },
        { label: 'turns', align: 'right', render: c => String(c.turns || 0) },
        { label: 'cost', align: 'right', cls: 'gold', render: c => fmtCost(c.cost) },
        { label: 'edit-turns', align: 'right', render: c => String(c.editTurns || 0) },
        { label: 'one-shot', align: 'right', render: c => String(c.oneShotTurns || 0) },
      ], cats, { empty: 'no category data' }) })
    + '</div>'
}

// "See all" for a dashboard panel: opens #/tracker/list/<key>, which shows the full list from the same payload.
function trackerSeeAll(d, key) {
  const def = trackerListDefs(d)[key]
  return def ? uiSeeAll(def.rows.length, '#/tracker/list/' + key + trackerQuery()) : ''
}

// The full lists behind the dashboard panels, built from /api/tracker.json (it already carries every row).
function trackerListDefs(d) {
  if (!d) return {}
  const back = '#/tracker' + trackerQuery()
  const base = (key, title, rows, cols, text) => ({ key: 'tracker:' + key, title: title, backHref: back, backLabel: 'Token Tracker', rows: rows || [], cols: cols, text: text })
  const num = (label, f) => ({ label: label, align: 'right', render: r => String(f(r) || 0), sort: r => Number(f(r)) || 0 })
  const cost = { label: 'cost', align: 'right', cls: 'gold', render: r => fmtCostEst(r.cost, r.estimatedCost), sort: r => r.cost || 0 }
  const name = (label, f, html) => ({ label: label, render: html || (r => escapeHtml(f(r))), sort: r => String(f(r) || '') })
  return {
    projects: base('projects', 'Projects', d.projects, [name('name', p => shortProject(p.name)), cost, num('calls', p => p.calls), num('sessions', p => p.sessions)], p => p.name),
    models: base('models', 'Models', d.models, [name('model', m => m.name), cost, num('calls', m => m.calls),
      { label: 'in/out', align: 'right', render: m => fmtTokens(m.inputTokens) + ' / ' + fmtTokens(m.outputTokens), sort: m => (m.inputTokens || 0) + (m.outputTokens || 0) }], m => m.name),
    tools: base('tools', 'Core Tools', d.tools, [name('tool', t => t.name), num('calls', t => t.calls)], t => t.name),
    mcp: base('mcp', 'MCP Servers', d.mcpServers, [name('server', m => m.name), num('calls', m => m.calls)], m => m.name),
    bash: base('bash', 'Bash Commands', d.shellCommands, [name('command', b => b.name || b.command, b => '<code>' + escapeHtml(b.name || b.command || '') + '</code>'), num('calls', b => b.calls)], b => b.name || b.command),
    categories: base('categories', 'Categories', d.activities, [name('category', c => c.category || c.name), num('turns', c => c.turns),
      { label: 'cost', align: 'right', cls: 'gold', render: c => fmtCost(c.cost), sort: c => c.cost || 0 }, num('edit-turns', c => c.editTurns), num('one-shot', c => c.oneShotTurns)], c => c.category || c.name),
  }
}

function renderTrackerList() {
  if (!TRACKER_DATA) return '<div class="spinner">Loading…</div>'
  return uiListPage(trackerListDefs(TRACKER_DATA)[STATE.trackerList])
}

function renderTrackerSessionsIndex() {
  const allRows = TRACKER_SESSIONS || []
  const rows = chartRangeFilter(allRows)
  if (allRows.length === 0) return '<div class="empty">No sessions for this period/provider.</div>'
  const q = (document.getElementById('tracker-sessions-filter') || {}).value || ''
  const ql = q.trim().toLowerCase()
  const filtered = ql
    ? rows.filter(s => (s.sessionId + ' ' + (s.project || '') + ' ' + s.dominantModel).toLowerCase().includes(ql))
    : rows
  const maxCost = Math.max(...filtered.map(s => s.cost || 0), 0.0001)
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  if (STATE.trackerSessionsPage >= totalPages) STATE.trackerSessionsPage = totalPages - 1
  if (STATE.trackerSessionsPage < 0) STATE.trackerSessionsPage = 0
  const pageRows = paginate(filtered, STATE.trackerSessionsPage, PAGE_SIZE)
  const body = pageRows.map(s => '<tr class="row-link" data-session="' + escapeHtml(s.sessionId) + '">'
    + '<td><code>' + shortSession(s.sessionId) + '</code></td>'
    + '<td>' + escapeHtml(shortProject(s.project)) + '</td>'
    + '<td class="ts">' + fmtDate(s.firstTs) + '</td>'
    + '<td class="ts">' + fmtDate(s.lastTs) + '</td>'
    + '<td>' + bar(s.cost, maxCost, 70) + ' <span class="gold">' + fmtCostEst(s.cost, s.estimatedCost) + '</span></td>'
    + '<td class="right">' + s.apiCalls + '</td>'
    + '<td class="right">' + fmtTokens(s.inputTokens) + ' / ' + fmtTokens(s.outputTokens) + '</td>'
    + '<td>' + escapeHtml(s.dominantModel || '–') + '</td>'
    + '<td class="right">' + s.toolCount + (s.mcpCount ? ' + ' + s.mcpCount + ' mcp' : '') + '</td>'
    + '</tr>').join('')
  const paginationHtml = uiPager(STATE.trackerSessionsPage, totalPages, 'STATE.trackerSessionsPage = STATE.trackerSessionsPage-1; render()', 'STATE.trackerSessionsPage = STATE.trackerSessionsPage+1; render()')
  return ''
    + '<div style="display:flex;align-items:center;gap:14px;margin-bottom:10px">'
    + '<a href="#/tracker' + trackerQuery() + '" class="accent">← dashboard</a>'
    + '<div class="big" style="font-size:18px">' + filtered.length + ' / ' + rows.length + ' sessions</div>'
    + chartRangeChip()
    + '<div style="color:var(--dim);font-size:12px">' + escapeHtml((TRACKER_DATA && TRACKER_DATA.period) || STATE.period) + '  ·  ' + escapeHtml(STATE.provider) + '</div>'
    + '<input id="tracker-sessions-filter" placeholder="filter by session id, project, or model…" style="margin-left:auto;min-width:300px"/>'
    + '</div>'
    + '<div class="card span-12" style="padding:0;overflow:hidden">'
    + '<table><thead><tr>'
    + '<th>session</th><th>project</th><th>started</th><th>ended</th><th>cost</th>'
    + '<th class="right">calls</th><th class="right">in / out</th><th>model</th><th class="right">tools</th>'
    + '</tr></thead><tbody>' + body + '</tbody></table>'
    + '</div>'
    + paginationHtml
}

function renderTrackerSessionDetail() {
  const d = TRACKER_SESSION_DETAIL
  if (!d) {
    return '<div class="empty">Session <code>' + escapeHtml(STATE.selectedTrackerSession || '') + '</code> not found in any tracked period. ' +
      '<br><a href="#/tracker' + trackerQuery() + '" class="accent">← back to dashboard</a></div>'
  }
  const fallback = d._fallback
    ? '<div class="badge" title="Falling back to all-time/all-providers because the active filter excludes this session">scope: ' + escapeHtml(d._fallback) + '</div>'
    : ''
  const totalTokens = (d.inputTokens || 0) + (d.outputTokens || 0)
  const maxModelCost = Math.max(...(d.models || []).map(m => m.cost || 0), 0.0001)
  const maxToolCalls = Math.max(...(d.tools || []).map(t => t.calls || 0), 1)
  const maxMcpCalls  = Math.max(...(d.mcp || []).map(m => m.calls || 0), 1)
  const maxBashCalls = Math.max(...(d.bash || []).map(b => b.calls || 0), 1)
  const maxCatCost   = Math.max(...(d.categories || []).map(c => c.cost || 0), 0.0001)
  const maxDailyCost = Math.max(...(d.daily || []).map(x => x.cost || 0), 0.0001)
  return ''
    + '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px">'
    + '<a href="#/tracker/sessions' + trackerQuery() + '" class="accent">← all sessions</a>'
    + '<div style="font-weight:600">' + escapeHtml(shortProject(d.project)) + '</div>'
    + '<code style="color:var(--dim)">' + escapeHtml(d.sessionId) + '</code>'
    + fallback
    + '<a href="#/timeline/' + encodeURIComponent(d.sessionId) + '?mode=diagram" class="accent" style="margin-left:auto">see context timeline →</a>'
    + '</div>'
    + '<div class="grid">'
    + uiStat({ span: 3, label: 'Cost', tone: 'gold', valueHtml: fmtCostEst(d.cost, d.estimatedCost), sub: d.apiCalls + ' API calls  \u00b7  ' + d.turnCount + ' turns', extraHtml: estSub(d.estimatedCost) })
    + uiStat({ span: 3, label: 'Tokens', value: fmtTokens(totalTokens), sub: 'in: ' + fmtTokens(d.inputTokens) + '  ·  out: ' + fmtTokens(d.outputTokens) })
    + uiStat({ span: 3, label: 'Cache', value: fmtTokens(d.cacheReadTokens), sub: 'writes: ' + fmtTokens(d.cacheWriteTokens) })
    + uiStat({ span: 3, label: 'Window', valueHtml: '<span style="font-size:13px;font-weight:400">' + fmtDate(d.firstTs) + '</span>', subHtml: '→ ' + fmtDate(d.lastTs) })
    + uiPanel({ span: 12, title: 'Daily breakdown', html: uiTable([
        { label: 'date', render: x => escapeHtml(x.date) },
        { label: 'calls', align: 'right', render: x => String(x.calls) },
        { label: 'cost', render: x => bar(x.cost, maxDailyCost, 120) + ' <span class="gold">' + fmtCostEst(x.cost, x.estimatedCost) + '</span>' },
      ], d.daily || [], { empty: 'no daily data' }) })
    + renderTrackerDetailModels(d, maxModelCost)
    + renderTrackerDetailCategories(d, maxCatCost)
    + renderTrackerDetailTools(d, maxToolCalls)
    + renderTrackerDetailMcp(d, maxMcpCalls)
    + renderTrackerDetailBash(d, maxBashCalls)
    + '</div>'
}

// Per-table paginators for the tracker session detail. Each has its own STATE key (trackerModelsPage, trackerCatsPage,
// trackerToolsPage, trackerMcpPage, trackerBashPage); gotoTrackerSession resets all five to 0 so the detail page opens
// cleanly. The pager only shows when a table has more than one page.
function trackerPagedPanel(title, span, rows, stateKey, cols, empty, head) {
  if (!(rows || []).length) return uiPanel({ span: span, title: title, html: uiEmpty(empty) })
  const pages = Math.max(1, Math.ceil(rows.length / PD))
  if (STATE[stateKey] >= pages) STATE[stateKey] = pages - 1
  if (!(STATE[stateKey] > 0)) STATE[stateKey] = 0
  const slice = paginate(rows, STATE[stateKey], PD)
  return uiPanel({ span: span, title: title, html: uiTable(cols, slice, { empty: 'No rows on this page.', head: head })
    + uiPager(STATE[stateKey], pages, 'STATE.' + stateKey + '--; render()', 'STATE.' + stateKey + '++; render()') })
}
function renderTrackerDetailModels(d, maxModelCost) {
  return trackerPagedPanel('Models', 6, d.models, 'trackerModelsPage', [
    { label: 'model', render: m => escapeHtml(m.name) },
    { label: 'calls', align: 'right', render: m => String(m.calls) },
    { label: 'cost', render: m => bar(m.cost, maxModelCost) + ' <span class="gold">' + fmtCostEst(m.cost, m.estimatedCost) + '</span>' },
    { label: 'in / out', align: 'right', render: m => fmtTokens(m.inputTokens) + ' / ' + fmtTokens(m.outputTokens) },
  ], 'no models')
}
function renderTrackerDetailCategories(d, maxCatCost) {
  return trackerPagedPanel('Categories', 6, d.categories, 'trackerCatsPage', [
    { label: 'category', render: c => escapeHtml(c.name) },
    { label: 'turns', align: 'right', render: c => String(c.turns) },
    { label: 'cost', render: c => bar(c.cost, maxCatCost) + ' <span class="gold">' + fmtCost(c.cost) + '</span>' },
    { label: 'edit', align: 'right', render: c => String(c.editTurns) },
    { label: 'one-shot', align: 'right', render: c => String(c.oneShotTurns) },
  ], 'no category data')
}
function renderTrackerDetailTools(d, maxToolCalls) {
  return trackerPagedPanel('Core Tools', 4, d.tools, 'trackerToolsPage', [
    { render: t => '<span class="bar" style="width:' + Math.round((t.calls / maxToolCalls) * 70) + 'px;background:' + colorFor(t.name) + '"></span> ' + escapeHtml(t.name) },
    { align: 'right', render: t => String(t.calls) },
  ], 'no tool calls', false)
}
function renderTrackerDetailMcp(d, maxMcpCalls) {
  return trackerPagedPanel('MCP Servers', 4, d.mcp, 'trackerMcpPage', [
    { render: m => '<span class="bar" style="width:' + Math.round((m.calls / maxMcpCalls) * 70) + 'px;background:var(--c-Mcp)"></span> ' + escapeHtml(m.name) },
    { align: 'right', render: m => String(m.calls) },
  ], 'no MCP usage', false)
}
function renderTrackerDetailBash(d, maxBashCalls) {
  return trackerPagedPanel('Bash Commands', 4, d.bash, 'trackerBashPage', [
    { render: b => bar(b.calls, maxBashCalls, 50) + ' <code>' + escapeHtml(b.name.slice(0, 40)) + '</code>' },
    { align: 'right', render: b => String(b.calls) },
  ], 'no bash', false)
}

function renderDaily(daily, max) {
  if (!daily.length) return '<div class="empty">no daily data</div>'
  // Bars are class-based so .daily-bars in web-css.ts owns the responsive
  // height (clamp(60px, 10vh, 120px)) and per-bar styling. The bar height
  // uses a percentage of the .daily-bars container so it scales with the
  // window — replacing the previous inline px-height which capped at 80px.
  return '<div class="daily-bars">' +
    daily.map(d => {
      const pct = max > 0 ? Math.max(2, Math.round((d.cost / max) * 100)) : 2
      const est = d.estimatedCost > 0 ? ' (≈' + fmtCost(d.estimatedCost) + ' estimated)' : ''
      return '<div class="bar" title="' + escapeHtml(d.date) + ': ' + fmtCost(d.cost) + est + ' / ' + d.calls + ' calls" ' +
             'style="height: ' + pct + '%"></div>'
    }).join('') + '</div>' +
    '<div style="display:flex;justify-content:space-between;color:var(--dim);font-size:10px;margin-top:4px"><span>' +
    escapeHtml(daily[0].date) + '</span><span>' + escapeHtml(daily[daily.length-1].date) + '</span></div>'
}
`
