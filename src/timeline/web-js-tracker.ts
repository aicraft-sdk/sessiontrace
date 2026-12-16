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
  const projects = (d.projects || []).slice(0, 10)
  const models = (d.models || []).slice(0, 8)
  const tools = (d.tools || []).slice(0, 10)
  const mcp = (d.mcpServers || []).slice(0, 8)
  const bash = (d.shellCommands || []).slice(0, 10)
  const cats = (d.activities || []).slice(0, 10)
  const daily = (d.daily || []).slice(-30)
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
  const maxToolCalls   = Math.max(...tools.map(t => t.calls || 0), 1)
  const maxMcpCalls    = Math.max(...mcp.map(m => m.calls || 0), 1)
  const maxBashCalls   = Math.max(...bash.map(b => b.calls || 0), 1)
  const maxDaily       = Math.max(...daily.map(x => x.cost || 0), 0.0001)
  return ''
    + diagBanner
    + '<div class="grid">'
    + '<div class="card span-3"><h3>Total Cost</h3><div class="big gold">' + fmtCostEst(ov.cost, ov.estimatedCost) + '</div><div class="sub">' + (ov.calls || 0) + ' API calls</div>' + estSub(ov.estimatedCost) + '</div>'
    + '<div class="card span-3"><h3>Sessions</h3><div class="big">' + (ov.sessions || 0) + '</div><div class="sub">' + (ov.cacheHitPercent || 0).toFixed(1) + '% cache hit</div></div>'
    + '<div class="card span-3"><h3>Tokens</h3><div class="big">' + fmtTokens(((ov.tokens || {}).input || 0) + ((ov.tokens || {}).output || 0)) + '</div><div class="sub">in: ' + fmtTokens((ov.tokens || {}).input) + '  ·  out: ' + fmtTokens((ov.tokens || {}).output) + '</div></div>'
    + '<div class="card span-3"><h3>Cache</h3><div class="big">' + fmtTokens((ov.tokens || {}).cacheRead) + '</div><div class="sub">writes: ' + fmtTokens((ov.tokens || {}).cacheWrite) + '</div></div>'
    + '<div class="card span-8"><h3>Daily Activity</h3>' + renderDaily(daily, maxDaily) + '</div>'
    + '<div class="card span-4">'
    + '<div style="display:flex;align-items:baseline;justify-content:space-between;margin-bottom:8px">'
    + '<h3 style="margin:0">Top Sessions</h3>'
    + '<a href="#/tracker/sessions' + trackerQuery() + '" class="accent" style="font-size:11px">see all →</a>'
    + '</div>'
    + '<table><tbody>'
    + top.map(s => '<tr class="row-link" data-session="' + escapeHtml(s.sessionId || '') + '">'
        + '<td>' + escapeHtml((s.date || '').slice(0,10)) + '</td>'
        + '<td>' + escapeHtml(shortProject(s.project)) + '</td>'
        + '<td class="right gold">' + fmtCostEst(s.cost, s.estimatedCost) + '</td>'
        + '</tr>').join('')
    + (top.length === 0 ? '<tr><td class="empty">no sessions</td></tr>' : '')
    + '</tbody></table></div>'
    + '<div class="card span-6"><h3>Projects</h3><table><thead><tr><th>name</th><th class="right">cost</th><th class="right">calls</th><th class="right">sessions</th></tr></thead><tbody>'
    + projects.map(p => '<tr><td>' + bar(p.cost, maxProjectCost) + ' ' + escapeHtml(shortProject(p.name)) + '</td><td class="right gold">' + fmtCostEst(p.cost, p.estimatedCost) + '</td><td class="right">' + (p.calls || 0) + '</td><td class="right">' + (p.sessions || 0) + '</td></tr>').join('')
    + '</tbody></table></div>'
    + '<div class="card span-6"><h3>Models</h3><table><thead><tr><th>model</th><th class="right">cost</th><th class="right">calls</th><th class="right">in/out</th></tr></thead><tbody>'
    + models.map(m => '<tr><td>' + bar(m.cost, maxModelCost) + ' ' + escapeHtml(m.name) + '</td><td class="right gold">' + fmtCostEst(m.cost, m.estimatedCost) + '</td><td class="right">' + (m.calls || 0) + '</td><td class="right">' + fmtTokens(m.inputTokens) + ' / ' + fmtTokens(m.outputTokens) + '</td></tr>').join('')
    + '</tbody></table></div>'
    + '<div class="card span-4"><h3>Core Tools</h3><table><tbody>'
    + tools.map(t => '<tr><td><span class="bar" style="width:' + Math.round((t.calls / maxToolCalls) * 70) + 'px;background:' + colorFor(t.name) + '"></span> ' + escapeHtml(t.name) + '</td><td class="right">' + (t.calls || 0) + '</td></tr>').join('')
    + '</tbody></table></div>'
    + '<div class="card span-4"><h3>MCP Servers</h3><table><tbody>'
    + mcp.map(m => '<tr><td><span class="bar" style="width:' + Math.round((m.calls / maxMcpCalls) * 70) + 'px;background:var(--c-Mcp)"></span> ' + escapeHtml(m.name) + '</td><td class="right">' + (m.calls || 0) + '</td></tr>').join('')
    + (mcp.length === 0 ? '<tr><td class="empty">no MCP usage</td></tr>' : '')
    + '</tbody></table></div>'
    + '<div class="card span-4"><h3>Bash Commands</h3><table><tbody>'
    + bash.map(b => '<tr><td>' + bar(b.calls, maxBashCalls, 50) + ' <code>' + escapeHtml((b.name || b.command || '').slice(0, 40)) + '</code></td><td class="right">' + (b.calls || 0) + '</td></tr>').join('')
    + (bash.length === 0 ? '<tr><td class="empty">no bash</td></tr>' : '')
    + '</tbody></table></div>'
    + '<div class="card span-12"><h3>Categories</h3><table><thead><tr><th>category</th><th class="right">turns</th><th class="right">cost</th><th class="right">edit-turns</th><th class="right">one-shot</th></tr></thead><tbody>'
    + cats.map(c => '<tr><td>' + escapeHtml(c.category || c.name) + '</td><td class="right">' + (c.turns || 0) + '</td><td class="right gold">' + fmtCost(c.cost) + '</td><td class="right">' + (c.editTurns || 0) + '</td><td class="right">' + (c.oneShotTurns || 0) + '</td></tr>').join('')
    + '</tbody></table></div>'
    + '</div>'
}

function renderTrackerSessionsIndex() {
  const rows = TRACKER_SESSIONS || []
  if (rows.length === 0) return '<div class="empty">No sessions for this period/provider.</div>'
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
  const prevDisabled = STATE.trackerSessionsPage <= 0 ? ' disabled' : ''
  const nextDisabled = STATE.trackerSessionsPage >= totalPages - 1 ? ' disabled' : ''
  const paginationHtml = '<div class="pagination">'
    + '<button onclick="STATE.trackerSessionsPage = STATE.trackerSessionsPage-1; render()"' + prevDisabled + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (STATE.trackerSessionsPage + 1) + ' of ' + totalPages + '</span>'
    + '<button onclick="STATE.trackerSessionsPage = STATE.trackerSessionsPage+1; render()"' + nextDisabled + '>Next</button>'
    + '</div>'
  return ''
    + '<div style="display:flex;align-items:center;gap:14px;margin-bottom:10px">'
    + '<a href="#/tracker' + trackerQuery() + '" class="accent">← dashboard</a>'
    + '<div class="big" style="font-size:18px">' + filtered.length + ' / ' + rows.length + ' sessions</div>'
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
    + '<div class="card span-3"><h3>Cost</h3><div class="big gold">' + fmtCostEst(d.cost, d.estimatedCost) + '</div><div class="sub">' + d.apiCalls + ' API calls  ·  ' + d.turnCount + ' turns</div>' + estSub(d.estimatedCost) + '</div>'
    + '<div class="card span-3"><h3>Tokens</h3><div class="big">' + fmtTokens(totalTokens) + '</div><div class="sub">in: ' + fmtTokens(d.inputTokens) + '  ·  out: ' + fmtTokens(d.outputTokens) + '</div></div>'
    + '<div class="card span-3"><h3>Cache</h3><div class="big">' + fmtTokens(d.cacheReadTokens) + '</div><div class="sub">writes: ' + fmtTokens(d.cacheWriteTokens) + '</div></div>'
    + '<div class="card span-3"><h3>Window</h3><div style="font-size:13px">' + fmtDate(d.firstTs) + '</div><div class="sub">→ ' + fmtDate(d.lastTs) + '</div></div>'
    + '<div class="card span-12"><h3>Daily breakdown</h3>'
    + (d.daily && d.daily.length
        ? '<table><thead><tr><th>date</th><th class="right">calls</th><th>cost</th></tr></thead><tbody>'
          + d.daily.map(x => '<tr><td>' + escapeHtml(x.date) + '</td><td class="right">' + x.calls + '</td><td>' + bar(x.cost, maxDailyCost, 120) + ' <span class="gold">' + fmtCostEst(x.cost, x.estimatedCost) + '</span></td></tr>').join('')
          + '</tbody></table>'
        : '<div class="empty">no daily data</div>')
    + '</div>'
    + renderTrackerDetailModels(d, maxModelCost)
    + renderTrackerDetailCategories(d, maxCatCost)
    + renderTrackerDetailTools(d, maxToolCalls)
    + renderTrackerDetailMcp(d, maxMcpCalls)
    + renderTrackerDetailBash(d, maxBashCalls)
    + '</div>'
}

// Per-table paginators for the tracker session detail. Each has its own
// STATE.trackerXxxPage; gotoTrackerSession resets all five to 0 so the
// detail page opens cleanly.
function renderTrackerDetailModels(d, maxModelCost) {
  if (!(d.models || []).length) return '<div class="card span-6"><h3>Models</h3><div class="empty">no models</div></div>'
  const total = d.models.length
  const pages = Math.max(1, Math.ceil(total / PD))
  if (STATE.trackerModelsPage >= pages) STATE.trackerModelsPage = pages - 1
  if (STATE.trackerModelsPage < 0) STATE.trackerModelsPage = 0
  const slice = paginate(d.models, STATE.trackerModelsPage, PD)
  const empty = slice.length === 0 ? '<tr><td colspan="4" class="empty">No rows on this page.</td></tr>' : ''
  const indicator = 'Page '+(STATE.trackerModelsPage+1)+' of '+(Math.max(0,Math.ceil((d.models||[]).length/PD)-1)+1)
  const prev = STATE.trackerModelsPage <= 0 ? ' disabled' : ''
  const next = STATE.trackerModelsPage >= pages-1 ? ' disabled' : ''
  return '<div class="card span-6"><h3>Models</h3>'
    + '<table><thead><tr><th>model</th><th class="right">calls</th><th>cost</th><th class="right">in / out</th></tr></thead><tbody>'
    + slice.map(m => '<tr><td>' + escapeHtml(m.name) + '</td><td class="right">' + m.calls + '</td><td>' + bar(m.cost, maxModelCost) + ' <span class="gold">' + fmtCostEst(m.cost, m.estimatedCost) + '</span></td><td class="right">' + fmtTokens(m.inputTokens) + ' / ' + fmtTokens(m.outputTokens) + '</td></tr>').join('')
    + empty
    + '</tbody></table>'
    + '<div class="pagination">'
    + '<button onclick="STATE.trackerModelsPage--; render()"' + prev + '>Prev</button>'
    + '<span class="page-indicator">' + indicator + '</span>'
    + '<button onclick="STATE.trackerModelsPage++; render()"' + next + '>Next</button>'
    + '</div></div>'
}
function renderTrackerDetailCategories(d, maxCatCost) {
  if (!(d.categories || []).length) return '<div class="card span-6"><h3>Categories</h3><div class="empty">no category data</div></div>'
  const total = d.categories.length
  const pages = Math.max(1, Math.ceil(total / PD))
  if (STATE.trackerCatsPage >= pages) STATE.trackerCatsPage = pages - 1
  if (STATE.trackerCatsPage < 0) STATE.trackerCatsPage = 0
  const slice = paginate(d.categories, STATE.trackerCatsPage, PD)
  const empty = slice.length === 0 ? '<tr><td colspan="5" class="empty">No rows on this page.</td></tr>' : ''
  const prev = STATE.trackerCatsPage <= 0 ? ' disabled' : ''
  const next = STATE.trackerCatsPage >= pages-1 ? ' disabled' : ''
  return '<div class="card span-6"><h3>Categories</h3>'
    + '<table><thead><tr><th>category</th><th class="right">turns</th><th>cost</th><th class="right">edit</th><th class="right">one-shot</th></tr></thead><tbody>'
    + slice.map(c => '<tr><td>' + escapeHtml(c.name) + '</td><td class="right">' + c.turns + '</td><td>' + bar(c.cost, maxCatCost) + ' <span class="gold">' + fmtCost(c.cost) + '</span></td><td class="right">' + c.editTurns + '</td><td class="right">' + c.oneShotTurns + '</td></tr>').join('')
    + empty
    + '</tbody></table>'
    + '<div class="pagination">'
    + '<button onclick="STATE.trackerCatsPage--; render()"' + prev + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (STATE.trackerCatsPage+1) + ' of ' + pages + '</span>'
    + '<button onclick="STATE.trackerCatsPage++; render()"' + next + '>Next</button>'
    + '</div></div>'
}
function renderTrackerDetailTools(d, maxToolCalls) {
  if (!(d.tools || []).length) return '<div class="card span-4"><h3>Core Tools</h3><div class="empty">no tool calls</div></div>'
  const total = d.tools.length
  const pages = Math.max(1, Math.ceil(total / PD))
  if (STATE.trackerToolsPage >= pages) STATE.trackerToolsPage = pages - 1
  if (STATE.trackerToolsPage < 0) STATE.trackerToolsPage = 0
  const slice = paginate(d.tools, STATE.trackerToolsPage, PD)
  const empty = slice.length === 0 ? '<tr><td colspan="2" class="empty">No rows on this page.</td></tr>' : ''
  const prev = STATE.trackerToolsPage <= 0 ? ' disabled' : ''
  const next = STATE.trackerToolsPage >= pages-1 ? ' disabled' : ''
  return '<div class="card span-4"><h3>Core Tools</h3>'
    + '<table><tbody>'
    + slice.map(t => '<tr><td><span class="bar" style="width:' + Math.round((t.calls / maxToolCalls) * 70) + 'px;background:' + colorFor(t.name) + '"></span> ' + escapeHtml(t.name) + '</td><td class="right">' + t.calls + '</td></tr>').join('')
    + empty
    + '</tbody></table>'
    + '<div class="pagination">'
    + '<button onclick="STATE.trackerToolsPage--; render()"' + prev + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (STATE.trackerToolsPage+1) + ' of ' + pages + '</span>'
    + '<button onclick="STATE.trackerToolsPage++; render()"' + next + '>Next</button>'
    + '</div></div>'
}
function renderTrackerDetailMcp(d, maxMcpCalls) {
  if (!(d.mcp || []).length) return '<div class="card span-4"><h3>MCP Servers</h3><div class="empty">no MCP usage</div></div>'
  const total = d.mcp.length
  const pages = Math.max(1, Math.ceil(total / PD))
  if (STATE.trackerMcpPage >= pages) STATE.trackerMcpPage = pages - 1
  if (STATE.trackerMcpPage < 0) STATE.trackerMcpPage = 0
  const slice = paginate(d.mcp, STATE.trackerMcpPage, PD)
  const empty = slice.length === 0 ? '<tr><td colspan="2" class="empty">No rows on this page.</td></tr>' : ''
  const prev = STATE.trackerMcpPage <= 0 ? ' disabled' : ''
  const next = STATE.trackerMcpPage >= pages-1 ? ' disabled' : ''
  return '<div class="card span-4"><h3>MCP Servers</h3>'
    + '<table><tbody>'
    + slice.map(m => '<tr><td><span class="bar" style="width:' + Math.round((m.calls / maxMcpCalls) * 70) + 'px;background:var(--c-Mcp)"></span> ' + escapeHtml(m.name) + '</td><td class="right">' + m.calls + '</td></tr>').join('')
    + empty
    + '</tbody></table>'
    + '<div class="pagination">'
    + '<button onclick="STATE.trackerMcpPage--; render()"' + prev + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (STATE.trackerMcpPage+1) + ' of ' + pages + '</span>'
    + '<button onclick="STATE.trackerMcpPage++; render()"' + next + '>Next</button>'
    + '</div></div>'
}
function renderTrackerDetailBash(d, maxBashCalls) {
  if (!(d.bash || []).length) return '<div class="card span-4"><h3>Bash Commands</h3><div class="empty">no bash</div></div>'
  const total = d.bash.length
  const pages = Math.max(1, Math.ceil(total / PD))
  if (STATE.trackerBashPage >= pages) STATE.trackerBashPage = pages - 1
  if (STATE.trackerBashPage < 0) STATE.trackerBashPage = 0
  const slice = paginate(d.bash, STATE.trackerBashPage, PD)
  const empty = slice.length === 0 ? '<tr><td colspan="2" class="empty">No rows on this page.</td></tr>' : ''
  const prev = STATE.trackerBashPage <= 0 ? ' disabled' : ''
  const next = STATE.trackerBashPage >= pages-1 ? ' disabled' : ''
  return '<div class="card span-4"><h3>Bash Commands</h3>'
    + '<table><tbody>'
    + slice.map(b => '<tr><td>' + bar(b.calls, maxBashCalls, 50) + ' <code>' + escapeHtml(b.name.slice(0, 40)) + '</code></td><td class="right">' + b.calls + '</td></tr>').join('')
    + empty
    + '</tbody></table>'
    + '<div class="pagination">'
    + '<button onclick="STATE.trackerBashPage--; render()"' + prev + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (STATE.trackerBashPage+1) + ' of ' + pages + '</span>'
    + '<button onclick="STATE.trackerBashPage++; render()"' + next + '>Next</button>'
    + '</div></div>'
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
