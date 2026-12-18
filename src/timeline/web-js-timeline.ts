// Timeline-side render functions (sessions list + session detail
// header + plain list view). The horizontal flow diagram lives in
// web-js-timeline-diagram.ts; both are concatenated into the same
// <script> block at emit time so all helpers (STATE, fmt*, colorFor,
// summarize, escapeHtml, …) resolve at runtime.
export const TIMELINE_JS = String.raw`
function renderSessionsList() {
  const all = SESSIONS_DATA || []
  if (all.length === 0) {
    if (document.documentElement.hasAttribute('data-app')) {
      return '<div class="empty">No sessions captured yet. Open Settings from the sessiontrace menu bar icon and press Connect for Claude Code or Cursor (restart Cursor after), then start a session.</div>'
    }
    return '<div class="empty">No sessions captured yet. Run <code>sessiontrace init-hooks</code> (Claude Code) or <code>sessiontrace init-hooks --provider cursor</code> (Cursor, then restart it), then start a session — or open the timeline to see synthesized history once you have any.</div>'
  }
  const now = Date.now()
  // Topbar period (by last activity) and provider (web-js-filters.ts).
  const sessions = scopeSessions(all, now)
  const q = (document.getElementById('sessions-filter') || {}).value || ''
  const ql = q.trim().toLowerCase()
  const filtered = ql
    ? sessions.filter(s => (s.sessionId + ' ' + (s.projectId || '') + ' ' + shortProject(s.projectId)).toLowerCase().includes(ql))
    : sessions
  const live = filtered.filter(s => s.isLive).length
  const filteredSessions = filtered
  const totalPages = Math.max(1, Math.ceil(filteredSessions.length / PAGE_SIZE))
  if (STATE.sessionsPage >= totalPages) STATE.sessionsPage = totalPages - 1
  if (STATE.sessionsPage < 0) STATE.sessionsPage = 0
  const pageRows = paginate(filteredSessions, STATE.sessionsPage, PAGE_SIZE)
  const rows = pageRows.map(s => {
    const liveBadge = s.isLive
      ? '<span class="badge" style="background:var(--good);color:#000;font-weight:600">LIVE</span>'
      : (s.hasStop ? '<span class="badge">stopped</span>' : '<span class="badge">idle</span>')
    const liveCap = s.hasLiveCapture
      ? '<span class="badge accent" title="Captured by sessiontrace hook-handler">live capture</span>'
      : '<span class="badge" title="Reconstructed from session transcript">historical</span>'
    const cloudBadge = s.origin ? ' <span class="badge accent" title="Ran in a cloud VM (Claude Code on the web); imported with sessiontrace import">cloud</span>' : ''
    return '<tr class="row-link" data-session="' + escapeHtml(s.sessionId) + '">'
      + '<td>' + liveBadge + ' ' + liveCap + cloudBadge + '</td>'
      + '<td><code>' + shortSession(s.sessionId) + '</code></td>'
      + '<td>' + escapeHtml(shortProject(s.projectId)) + '</td>'
      + '<td class="ts">' + fmtDate(s.firstTs) + '</td>'
      + '<td class="ts">' + fmtDate(s.lastTs) + '</td>'
      + '<td class="ts">' + relAge(s.lastTs, now) + '</td>'
      + '<td class="right">' + s.eventCount + '</td>'
      + '<td><button class="btn-open" data-session="' + escapeHtml(s.sessionId) + '">Open diagram →</button></td>'
      + '</tr>'
  }).join('')
  const prevDisabled = STATE.sessionsPage <= 0 ? ' disabled' : ''
  const nextDisabled = STATE.sessionsPage >= totalPages - 1 ? ' disabled' : ''
  const paginationHtml = '<div class="pagination">'
    + '<button onclick="STATE.sessionsPage = STATE.sessionsPage-1; render()"' + prevDisabled + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (STATE.sessionsPage + 1) + ' of ' + totalPages + '</span>'
    + '<button onclick="STATE.sessionsPage = STATE.sessionsPage+1; render()"' + nextDisabled + '>Next</button>'
    + '</div>'
  return ''
    + '<div style="display:flex;align-items:baseline;gap:14px;margin-bottom:10px">'
    + '<div class="big" style="font-size:18px">' + sessions.length + ' sessions</div>'
    + '<div class="load-note">' + escapeHtml(scopeLabel()) + (sessions.length < all.length ? ' · ' + all.length + ' captured in all' : '') + '</div>'
    + (live > 0 ? '<div class="badge" style="background:var(--good);color:#000;font-weight:600">' + live + ' live</div>' : '')
    + '<input id="sessions-filter" placeholder="filter by session id or project…" style="margin-left:auto;min-width:280px"/>'
    + '</div>'
    + '<div class="card span-12" style="padding:0;overflow:hidden">'
    + '<table><thead><tr>'
    + '<th>status</th><th>session</th><th>project</th><th>started</th><th>last activity</th><th>age</th><th class="right">events</th><th></th>'
    + '</tr></thead><tbody>' + rows + '</tbody></table>'
    + (sessions.length === 0 ? '<div class="empty">No sessions for this period/provider. Try widening the period.</div>' : '')
    + '</div>'
    + paginationHtml
}

// Diagram node text (web-js-timeline-diagram.ts): a node is 200 px wide, and long names (MCP tools) ran into the
// next node. mcp__<server>__<tool> reads as "<server>: <tool>" (connector servers lose claude_ai_), cut to fit; the
// hover title and the details keep the whole name.
function shortToolName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name || '')
  if (!m) return name || ''
  return m[1].replace(/^claude_ai_/, '') + ': ' + m[2]
}
function fitNodeText(text, max) {
  const t = String(text || '')
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

function renderSessionDetail() {
  const events = SESSION_EVENTS || []
  const sid = STATE.selectedSession
  const sess = (SESSIONS_DATA || []).find(s => s.sessionId === sid)
  const header = renderSessionHeader(sess, events) + sessionWindowNote()
  if (events.length === 0 && STATE.timelineMode !== 'debug') {
    const where = sessionSinceIso() ? ' in this window' : ''
    return header + '<div class="empty">No events for session <code>' + escapeHtml(sid) + '</code>' + where + '.</div>'
  }
  if (STATE.timelineMode === 'debug') return header + renderSessionDebugView()
  return header + (STATE.timelineMode === 'list' ? renderSessionListView(events) : renderSessionDiagramView(events))
}

function renderSessionHeader(sess, events) {
  const sid = STATE.selectedSession
  const sessProject = (sess && sess.projectId) || (events[0] && events[0].projectId) || ''
  const isLive = sess ? sess.isLive : false
  const evCount = events.length
  const first = events[0] ? events[0].ts : ''
  const last = events[evCount - 1] ? events[evCount - 1].ts : ''
  const liveBadge = isLive
    ? '<span class="badge" style="background:var(--good);color:#000;font-weight:600">LIVE — refreshing every 3 s</span>'
    : (sess && sess.hasStop ? '<span class="badge">stopped</span>' : '<span class="badge">idle</span>')
  const cloudHdr = sess && sess.origin ? ' <span class="badge accent" title="Ran in a cloud VM (Claude Code on the web)">cloud</span>' : ''
  return '<div class="card span-12" style="margin-bottom:12px">'
    + '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">'
    + '<a href="#/timeline" class="accent">← all sessions</a>'
    + '<div style="font-weight:600">' + escapeHtml(shortProject(sessProject)) + '</div>'
    + '<code style="color:var(--dim)">' + escapeHtml(sid) + '</code>'
    + liveBadge + cloudHdr
    + '<a class="accent cmp-link" onclick="cmpPick(this,\'' + escapeHtml(sid) + '\')" style="margin-left:auto">Compare…</a>'
    + '<a href="#/tracker/session/' + encodeURIComponent(sid) + trackerQuery() + '" class="accent">see token usage →</a>'
    + '<div style="color:var(--dim);font-size:11px">'
    + evCount + ' events  ·  ' + fmtDate(first) + ' → ' + fmtDate(last)
    + '</div>'
    + '</div></div>'
}

const LIST_CAP = 1000
function renderSessionListView(events) {
  // One row per tool call: a PreToolUse whose PostToolUse is there is the same step twice.
  const done = new Set()
  for (const e of events) if (e.hookType === 'PostToolUse' && e.toolUseId) done.add(e.toolUseId)
  const steps = events.filter(e => !(e.hookType === 'PreToolUse' && e.toolUseId && done.has(e.toolUseId)))
  // A session over more than one day needs the date on each row, not only the time.
  const first = steps[0] ? new Date(steps[0].ts) : null, last = steps[steps.length - 1] ? new Date(steps[steps.length - 1].ts) : null
  const multiDay = !!(first && last && first.toDateString() !== last.toDateString())
  const rows = steps.slice().reverse().slice(0, LIST_CAP).map(e => {
    const label = e.toolName || e.hookType
    const color = colorFor(e.toolName, e.hookType)
    const summary = summarize(e).replace(/\s+/g, ' ').slice(0, 240)
    return '<tr' + (e.isError ? ' class="row-error"' : '') + '>'
      + '<td class="ts">' + (multiDay ? fmtDate(e.ts) : fmtTime(e.ts)) + '</td>'
      + '<td class="tool" style="color:' + color + '">' + escapeHtml(label) + '</td>'
      + '<td class="summary">' + escapeHtml(summary) + '</td>'
      + '</tr>'
  }).join('')
  const note = steps.length > LIST_CAP
    ? 'Newest ' + LIST_CAP.toLocaleString() + ' of ' + steps.length.toLocaleString() + ' steps. The diagram shows them all.'
    : steps.length.toLocaleString() + ' steps, newest first.'
  return '<div class="load-note">' + note + '</div>'
    + '<div class="card span-12 timeline-list" style="padding:0;overflow:hidden">'
    + '<table><thead><tr><th>' + (multiDay ? 'when' : 'time') + '</th><th>event/tool</th><th>summary</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div>'
}
`
