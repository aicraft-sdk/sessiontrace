// Session debugger view (Context Timeline → a session → Debug): what the model saw on each call and what went wrong.
// Reads /api/debug.json (see debug.ts). Concatenated into the page script like the other timeline modules, so
// STATE, escapeHtml, fmtTokens, fmtTime and fmtDate resolve at runtime.
export const TIMELINE_DEBUG_JS = String.raw`
let DEBUG_DATA = null

async function fetchSessionDebug(sessionId) {
  const r = await fetch('/api/debug.json?session=' + encodeURIComponent(sessionId))
  if (!r.ok) throw new Error('debug: HTTP ' + r.status)
  DEBUG_DATA = await r.json()
}

function debugFingerprint() {
  const d = DEBUG_DATA
  if (!d || d.session !== STATE.selectedSession) return 'none'
  return d.calls.length + ':' + d.issues.length + ':' + d.compactions.length + ':' + (d.calls.length ? d.calls[d.calls.length - 1].ts : '')
}

const DEBUG_KIND_LABEL = {
  api_error: 'API error', retry: 'retry', stop_failure: 'stopped on error', tool_error: 'tool error',
  max_tokens: 'output limit', notification: 'notification', session_end: 'session end',
}
const DEBUG_ERROR_KINDS = { api_error: 1, retry: 1, stop_failure: 1, tool_error: 1, max_tokens: 1 }

function dbgPct(n, d) { return d > 0 ? Math.round((n / d) * 100) : 0 }

function dbgTile(label, value, sub, tone) {
  return '<div class="dbg-tile' + (tone ? ' ' + tone : '') + '">'
    + '<div class="dbg-tile-label">' + escapeHtml(label) + '</div>'
    + '<div class="dbg-tile-value">' + value + '</div>'
    + (sub ? '<div class="dbg-tile-sub">' + sub + '</div>' : '')
    + '</div>'
}

function renderSessionDebugView() {
  const d = DEBUG_DATA
  if (!d || d.session !== STATE.selectedSession) return '<div class="empty">Loading the debugger…</div>'
  const s = d.summary
  const errs = s.apiErrors + s.stopFailures
  const tiles = '<div class="dbg-tiles">'
    + dbgTile('Model calls', String(s.calls), s.calls ? fmtTokens(s.outputTokens) + ' output · ' + fmtTokens(s.cacheReadTokens) + ' cache read' : (d.provider === 'cursor' ? 'Cursor hooks carry no per-call usage' : 'no transcript found'))
    + dbgTile('Peak context', s.peakContext ? fmtTokens(s.peakContext) : '–', s.peakContext ? dbgPct(s.peakContext, d.window) + '% of ' + fmtTokens(d.window) + ' window' : '', s.peakContext > d.window * 0.9 ? 'warn' : '')
    + dbgTile('API errors', String(errs), s.retries + ' retr' + (s.retries === 1 ? 'y' : 'ies'), errs ? 'bad' : (s.retries ? 'warn' : ''))
    + dbgTile('Tool errors', String(s.toolErrors), '', s.toolErrors ? 'warn' : '')
    + dbgTile('Compactions', String(s.compactions), '')
    + dbgTile('Subagents', String(s.subagents), '')
    + dbgTile('Ended', s.endReason ? '<span class="dbg-tile-text">' + escapeHtml(s.endReason.replace(/_/g, ' ')) + '</span>' : '–', s.notifications ? s.notifications + ' notification' + (s.notifications === 1 ? '' : 's') : '')
    + '</div>'
  const note = d.truncated ? '<div class="dbg-note">Very long session: only the first calls and issues are shown.</div>' : ''
  return '<div class="debug-view">' + tiles + note
    + renderDebugContextChart(d)
    + renderDebugLanes(d)
    + renderDebugStops(d)
    + renderDebugIssues(d)
    + renderDebugCalls(d)
    + '</div>'
}

// Context per model call: one bar per call in time order, main agent and subagents told apart by color and legend.
// Compactions are dashed rules, errors a mark above the call they happened after; the window is the top rule.
function renderDebugContextChart(d) {
  const calls = d.calls
  if (!calls.length) {
    const hookPeak = d.compactions.find(c => c.preTokens)
    return '<div class="card dbg-card"><h3>Context per call</h3><div class="dbg-empty">'
      + (hookPeak ? 'Context at compaction: ' + fmtTokens(hookPeak.preTokens) + ' tokens of ' + fmtTokens(d.window) + '.' : 'No model calls recorded for this session.')
      + '</div></div>'
  }
  const W = 1000, H = 220, padL = 52, padR = 12, padT = 14, padB = 26
  const plotW = W - padL - padR, plotH = H - padT - padB
  const peak = Math.max.apply(null, calls.map(c => c.context))
  const yMax = Math.max(peak, d.window * 0.25) * 1.08
  const top = Math.min(yMax, d.window)
  const y = (v) => padT + plotH - (v / yMax) * plotH
  const step = plotW / calls.length
  const bw = Math.max(1, Math.min(14, step - 2))
  let bars = ''
  calls.forEach((c, i) => {
    const x = padL + i * step + (step - bw) / 2
    const h = Math.max(1, (c.context / yMax) * plotH)
    const cls = c.lane === 'main' ? 'dbg-bar main' : 'dbg-bar sub'
    const tip = fmtTime(c.ts) + ' · ' + (c.lane === 'main' ? 'main agent' : laneLabel(d, c.lane)) + '\n'
      + 'context ' + c.context.toLocaleString() + ' tokens (' + dbgPct(c.context, d.window) + '%)\n'
      + 'output ' + c.output.toLocaleString() + ' · stop ' + (c.stopReason || '–') + (c.model ? '\n' + c.model : '')
      + (c.tools.length ? '\ntools: ' + c.tools.join(', ') : '')
    bars += '<rect class="' + cls + '" x="' + x.toFixed(1) + '" y="' + (padT + plotH - h).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="' + Math.min(2, bw / 2) + '"><title>' + escapeHtml(tip) + '</title></rect>'
  })
  // Index of the first call at or after an ISO time (calls are sorted).
  const idxAt = (ts) => { for (let i = 0; i < calls.length; i++) if (calls[i].ts >= ts) return i; return calls.length - 1 }
  let marks = ''
  for (const c of d.compactions) {
    const x = padL + idxAt(c.ts) * step
    marks += '<line class="dbg-compact" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + padT + '" y2="' + (padT + plotH) + '"><title>' + escapeHtml('compaction (' + c.trigger + ')' + (c.preTokens ? ', ' + c.preTokens.toLocaleString() + ' tokens before' : '') + ' at ' + fmtTime(c.ts)) + '</title></line>'
  }
  for (const it of d.issues) {
    if (!DEBUG_ERROR_KINDS[it.kind] || it.kind === 'tool_error') continue
    const i = idxAt(it.ts)
    const cx = padL + i * step + step / 2
    marks += '<path class="dbg-err" d="M' + (cx - 5).toFixed(1) + ',' + (padT - 2) + ' L' + (cx + 5).toFixed(1) + ',' + (padT - 2) + ' L' + cx.toFixed(1) + ',' + (padT + 7) + ' Z"><title>' + escapeHtml(DEBUG_KIND_LABEL[it.kind] + ' ' + it.label + ': ' + it.message + ' (' + fmtTime(it.ts) + ')') + '</title></path>'
  }
  let grid = ''
  for (const f of [0.25, 0.5, 0.75, 1]) {
    const v = top * f
    grid += '<line class="dbg-grid" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y(v).toFixed(1) + '" y2="' + y(v).toFixed(1) + '"/>'
      + '<text class="dbg-axis" x="' + (padL - 6) + '" y="' + (y(v) + 4).toFixed(1) + '" text-anchor="end">' + fmtTokens(v) + '</text>'
  }
  const windowRule = d.window <= yMax
    ? '<line class="dbg-window" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y(d.window).toFixed(1) + '" y2="' + y(d.window).toFixed(1) + '"/>'
      + '<text class="dbg-axis" x="' + (W - padR) + '" y="' + (y(d.window) - 4).toFixed(1) + '" text-anchor="end">window ' + fmtTokens(d.window) + '</text>'
    : ''
  const axisX = '<text class="dbg-axis" x="' + padL + '" y="' + (H - 6) + '">' + escapeHtml(fmtTime(calls[0].ts)) + '</text>'
    + '<text class="dbg-axis" x="' + (W - padR) + '" y="' + (H - 6) + '" text-anchor="end">' + escapeHtml(fmtTime(calls[calls.length - 1].ts)) + ' · ' + calls.length + ' calls</text>'
  const hasSub = calls.some(c => c.lane !== 'main')
  const legend = '<div class="dbg-legend">'
    + '<span><i class="sw main"></i>main agent</span>'
    + (hasSub ? '<span><i class="sw sub"></i>subagents</span>' : '')
    + (d.compactions.length ? '<span><i class="sw compact"></i>compaction</span>' : '')
    + (d.issues.some(i => DEBUG_ERROR_KINDS[i.kind] && i.kind !== 'tool_error') ? '<span><i class="sw err"></i>API error / retry</span>' : '')
    + '</div>'
  return '<div class="card dbg-card"><h3>Context per call</h3>' + legend
    + '<svg class="dbg-chart" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="Context tokens per model call">'
    + grid + windowRule + bars + marks + axisX + '</svg></div>'
}

function laneLabel(d, id) {
  const l = d.lanes.find(x => x.id === id)
  return l ? l.label : 'subagent'
}

// One row per agent on a shared time axis: its active span, a tick per model call, a dot per error.
function renderDebugLanes(d) {
  if (d.lanes.length === 0) return ''
  const t = (iso) => Date.parse(iso)
  const all = d.lanes.flatMap(l => [l.firstTs, l.lastTs]).filter(Boolean).map(t).filter(n => !isNaN(n))
  const t0 = Math.min.apply(null, all), t1 = Math.max.apply(null, all)
  const span = Math.max(1, t1 - t0)
  const pos = (iso) => ((t(iso) - t0) / span) * 100
  const rows = d.lanes.map(l => {
    const left = pos(l.firstTs), width = Math.max(0.6, pos(l.lastTs) - left)
    const ticks = d.calls.filter(c => c.lane === l.id).map(c => '<i class="dbg-tick" style="left:' + pos(c.ts).toFixed(2) + '%"></i>').join('')
    const errs = d.issues.filter(i => i.lane === l.id && DEBUG_ERROR_KINDS[i.kind]).map(i => '<i class="dbg-dot" style="left:' + pos(i.ts).toFixed(2) + '%" title="' + escapeHtml(DEBUG_KIND_LABEL[i.kind] + ': ' + i.message) + '"></i>').join('')
    const status = l.status ? '<span class="badge' + (l.status === 'error' || l.status === 'aborted' ? ' bad' : '') + '">' + escapeHtml(l.status) + '</span>' : ''
    return '<div class="dbg-lane">'
      + '<div class="dbg-lane-name"><span class="sw ' + (l.id === 'main' ? 'main' : 'sub') + '"></span>' + escapeHtml(l.label) + (l.id !== 'main' && l.id.indexOf('cursor-subagent-') !== 0 ? ' <code>' + escapeHtml(l.id.slice(0, 8)) + '</code>' : '') + '</div>'
      + '<div class="dbg-lane-track"><div class="dbg-lane-span ' + (l.id === 'main' ? 'main' : 'sub') + '" style="left:' + left.toFixed(2) + '%;width:' + width.toFixed(2) + '%"></div>' + ticks + errs + '</div>'
      + '<div class="dbg-lane-stats">' + (l.calls ? l.calls + ' calls · ' + fmtTokens(l.outputTokens) + ' out · peak ' + fmtTokens(l.peakContext) : '') + (l.errors ? (l.calls ? ' · ' : '') + '<span class="bad-text">' + l.errors + ' errors</span>' : '') + ' ' + status + '</div>'
      + '</div>'
  }).join('')
  return '<div class="card dbg-card"><h3>Agents</h3><div class="dbg-lanes">' + rows + '</div>'
    + '<div class="dbg-axis-row"><span>' + escapeHtml(fmtTime(new Date(t0).toISOString())) + '</span><span>' + escapeHtml(fmtTime(new Date(t1).toISOString())) + '</span></div></div>'
}

function renderDebugStops(d) {
  const entries = Object.entries(d.stopReasons).sort((a, b) => b[1] - a[1])
  if (!entries.length) return ''
  const bad = (k) => k.indexOf('api error') === 0 || k === 'max_tokens' || k === 'error' || k === 'refusal'
  return '<div class="card dbg-card"><h3>Stop reasons</h3><div class="dbg-chips">'
    + entries.map(([k, n]) => '<span class="dbg-chip' + (bad(k) ? ' bad' : '') + '">' + escapeHtml(k) + ' <b>' + n + '</b></span>').join('')
    + '</div></div>'
}

function renderDebugIssues(d) {
  if (!d.issues.length) return '<div class="card dbg-card"><h3>Issues</h3><div class="dbg-empty">No API errors, retries, failed tools, compactions or notifications recorded.</div></div>'
  const rows = d.issues.map(i => {
    const retry = i.kind === 'retry' && i.attempt ? ' (attempt ' + i.attempt + (i.maxRetries ? '/' + i.maxRetries : '') + (i.retryInMs ? ', next in ' + (i.retryInMs / 1000).toFixed(1) + ' s' : '') + ')' : ''
    return '<tr class="' + (DEBUG_ERROR_KINDS[i.kind] ? 'dbg-row-err' : '') + '">'
      + '<td class="ts">' + escapeHtml(fmtTime(i.ts)) + '</td>'
      + '<td>' + escapeHtml(i.lane === 'main' ? 'main' : laneLabel(d, i.lane)) + '</td>'
      + '<td><span class="dbg-kind ' + i.kind + '">' + escapeHtml(DEBUG_KIND_LABEL[i.kind] || i.kind) + '</span></td>'
      + '<td><code>' + escapeHtml(i.label) + '</code></td>'
      + '<td class="dbg-msg">' + escapeHtml(i.message) + escapeHtml(retry) + '</td>'
      + '</tr>'
  }).join('')
  return '<div class="card dbg-card" style="padding:0;overflow:hidden"><h3 style="padding:14px 16px 0">Issues (' + d.issues.length + ')</h3>'
    + '<table class="dbg-table"><thead><tr><th>time</th><th>agent</th><th>kind</th><th>type</th><th>message</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
}

function renderDebugCalls(d) {
  if (!d.calls.length) return ''
  const LIMIT = 300
  const shown = d.calls.slice(-LIMIT)
  const rows = shown.map(c => '<tr>'
    + '<td class="ts">' + escapeHtml(fmtTime(c.ts)) + '</td>'
    + '<td>' + escapeHtml(c.lane === 'main' ? 'main' : laneLabel(d, c.lane)) + '</td>'
    + '<td>' + escapeHtml(c.model.replace(/^claude-/, '')) + '</td>'
    + '<td class="right">' + fmtTokens(c.context) + ' <span class="dim">' + dbgPct(c.context, d.window) + '%</span></td>'
    + '<td class="right">' + dbgPct(c.cacheRead, c.context) + '%</td>'
    + '<td class="right">' + fmtTokens(c.output) + '</td>'
    + '<td>' + (c.stopReason ? '<code' + (c.stopReason === 'max_tokens' || c.stopReason === 'refusal' ? ' class="bad-text"' : '') + '>' + escapeHtml(c.stopReason) + '</code>' : '–') + '</td>'
    + '<td class="dbg-msg">' + escapeHtml(c.tools.join(', ')) + '</td>'
    + '</tr>').join('')
  return '<details class="card dbg-card dbg-calls"><summary><h3 style="display:inline">Model calls (' + d.calls.length + ')</h3>'
    + (d.calls.length > LIMIT ? ' <span class="dim">last ' + LIMIT + ' shown</span>' : '') + '</summary>'
    + '<table class="dbg-table"><thead><tr><th>time</th><th>agent</th><th>model</th><th class="right">context</th><th class="right">cached</th><th class="right">output</th><th>stop</th><th>tools</th></tr></thead><tbody>' + rows + '</tbody></table></details>'
}
`
