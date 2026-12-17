// Side-by-side session compare (browser JS): #/compare?a=<id>&b=<id>. Shows what each session cost, how long it ran,
// its tool mix, tool errors and anomalies, and where the two tool-call sequences diverge. Data comes from
// /api/compare.json. A "Compare" link on search results and on a session picks A, then B, then opens this page.
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const COMPARE_JS = String.raw`
const CMP = { a: '', b: '', data: null, dataKey: null, error: null, list: null, pick: null, seq: 0 }

function cmpHref(a, b, list) { return '#/compare' + (list ? '/list/' + list : '') + '?a=' + encodeURIComponent(a) + '&b=' + encodeURIComponent(b) }

// "Compare" links call this: the first click remembers the session, the second opens the page.
function cmpPick(el, id) {
  if (!CMP.pick || CMP.pick === id) {
    CMP.pick = id
    if (el) el.textContent = 'Picked: click Compare on another session'
    return
  }
  const a = CMP.pick
  CMP.pick = null
  location.hash = cmpHref(a, id)
}

function cmpDelta(a, b, fmt, lowerIsBetter) {
  if (a === b) return '<span class="dim">same</span>'
  const diff = b - a
  const good = lowerIsBetter ? diff < 0 : diff > 0
  return '<span class="' + (good ? 'cmp-good' : 'cmp-bad') + '">' + (diff > 0 ? '+' : '\u2212') + escapeHtml(fmt(Math.abs(diff))) + '</span>'
}

function cmpMetricRows(d) {
  const a = d.a, b = d.b
  const num = v => String(Math.round(v))
  const cost = (s) => fmtCost(s.costUSD) + (s.costSource === 'hooks' ? ' (est.)' : '')
  const anom = s => Object.values(s.anomalies).reduce((x, y) => x + y, 0)
  return [
    { label: 'Cost', a: cost(a), b: cost(b), delta: cmpDelta(a.costUSD, b.costUSD, fmtCost, true) },
    { label: 'Tokens in', a: fmtTokens(a.tokensIn), b: fmtTokens(b.tokensIn), delta: cmpDelta(a.tokensIn, b.tokensIn, fmtTokens, true) },
    { label: 'Tokens out', a: fmtTokens(a.tokensOut), b: fmtTokens(b.tokensOut), delta: cmpDelta(a.tokensOut, b.tokensOut, fmtTokens, true) },
    { label: 'Duration', a: fmtDuration(a.durationMs), b: fmtDuration(b.durationMs), delta: cmpDelta(a.durationMs, b.durationMs, fmtDuration, true) },
    { label: 'Prompts', a: num(a.prompts), b: num(b.prompts), delta: cmpDelta(a.prompts, b.prompts, num, true) },
    { label: 'Tool calls', a: num(a.toolCalls), b: num(b.toolCalls), delta: cmpDelta(a.toolCalls, b.toolCalls, num, true) },
    { label: 'Tool errors', a: num(a.errors), b: num(b.errors), delta: cmpDelta(a.errors, b.errors, num, true) },
    { label: 'Anomalies', a: num(anom(a)), b: num(anom(b)), delta: cmpDelta(anom(a), anom(b), num, true) },
    { label: 'Compactions', a: num(a.compactions), b: num(b.compactions), delta: cmpDelta(a.compactions, b.compactions, num, true) },
    { label: 'Subagents', a: num(a.subagents), b: num(b.subagents), delta: cmpDelta(a.subagents, b.subagents, num, false) },
  ]
}

function cmpToolRows(d) {
  const names = {}
  for (const n in d.a.tools) names[n] = 1
  for (const n in d.b.tools) names[n] = 1
  const z = { calls: 0, errors: 0 }
  return Object.keys(names).map(n => ({ name: n, a: d.a.tools[n] || z, b: d.b.tools[n] || z }))
    .sort((x, y) => (y.a.calls + y.b.calls) - (x.a.calls + x.b.calls))
}

function cmpToolCols() {
  const cell = (side, f) => ({ align: 'right', render: r => String(r[side][f]), sort: r => r[side][f] })
  return [
    { label: 'tool', render: r => escapeHtml(r.name), sort: r => r.name },
    Object.assign({ label: 'A calls' }, cell('a', 'calls')), Object.assign({ label: 'B calls' }, cell('b', 'calls')),
    Object.assign({ label: 'A errors' }, cell('a', 'errors')), Object.assign({ label: 'B errors' }, cell('b', 'errors')),
  ]
}

function cmpSeqCols() {
  const side = (k) => r => r[k] === null ? '<span class="dim">\u2014</span>' : escapeHtml(r[k])
  return [
    { label: '#', align: 'right', render: (r, i) => String(i + 1) },
    { label: 'A', render: side('a') },
    { label: 'B', render: side('b') },
    { label: '', render: r => r.same ? '' : '<span class="badge">differs</span>' },
  ]
}

function cmpListDef(d) {
  const key = 'compare:' + CMP.a + ':' + CMP.b + ':' + CMP.list
  const back = { backHref: cmpHref(CMP.a, CMP.b), backLabel: 'Compare' }
  if (CMP.list === 'tools') return Object.assign({ key: key, title: 'Tools in either session', rows: cmpToolRows(d), cols: cmpToolCols(), text: r => r.name }, back)
  if (CMP.list === 'sequence') return Object.assign({ key: key, title: 'Tool sequence', rows: d.sequence, cols: cmpSeqCols() }, back)
  return null
}

function cmpHeaderCell(s, who) {
  return '<a class="accent" href="#/timeline/' + encodeURIComponent(s.sessionId) + '"><code>' + escapeHtml(shortSession(s.sessionId)) + '</code></a> '
    + '<span class="dim">' + escapeHtml(s.provider) + ' \u00b7 ' + escapeHtml(shortProject(s.project)) + '</span>'
}

function cmpRenderPage(d) {
  const metrics = uiTable([
    { label: 'metric', render: r => escapeHtml(r.label) },
    { label: 'A', align: 'right', render: r => escapeHtml(r.a) },
    { label: 'B', align: 'right', render: r => escapeHtml(r.b) },
    { label: 'B vs A', align: 'right', render: r => r.delta },
  ], cmpMetricRows(d))
  const tools = cmpToolRows(d)
  const anomalyRows = []
  const types = {}
  for (const t in d.a.anomalies) types[t] = 1
  for (const t in d.b.anomalies) types[t] = 1
  for (const t in types) anomalyRows.push({ name: t, a: d.a.anomalies[t] || 0, b: d.b.anomalies[t] || 0 })
  const stepsText = d.steps.skipped ? d.steps.skipped : d.steps.shared + ' tool calls in both, ' + d.steps.onlyA + ' only in A, ' + d.steps.onlyB + ' only in B.'
  return '<div class="cmp-head"><div><b>A</b> ' + cmpHeaderCell(d.a) + '</div><div><b>B</b> ' + cmpHeaderCell(d.b) + '</div>'
    + '<a class="accent" href="' + cmpHref(CMP.b, CMP.a) + '">swap</a></div>'
    + '<div class="grid">'
    + uiPanel({ span: 12, title: 'Overview', html: metrics })
    + uiPanel({ span: 6, title: 'Tools', actionHtml: uiSeeAll(tools.length, cmpHref(CMP.a, CMP.b, 'tools')), html: uiTable(cmpToolCols(), tools, { limit: UI_LIST_LIMIT, empty: 'No tool calls' }) })
    + uiPanel({ span: 6, title: 'Anomalies', html: uiTable([
        { label: 'type', render: r => escapeHtml(r.name) },
        { label: 'A', align: 'right', render: r => String(r.a) },
        { label: 'B', align: 'right', render: r => String(r.b) },
      ], anomalyRows, { limit: UI_LIST_LIMIT, empty: 'None found in either session' }) })
    + uiPanel({ span: 12, title: 'Where they diverge', hint: stepsText, actionHtml: uiSeeAll(d.sequence.length, cmpHref(CMP.a, CMP.b, 'sequence')),
        html: d.sequence.length ? uiTable(cmpSeqCols(), d.sequence, { limit: UI_LIST_LIMIT }) : '' })
    + '</div>'
}

function cmpForm() {
  return '<div class="cmp-form"><input id="cmp-a" placeholder="Session A id" value="' + uiAttr(CMP.a) + '"/><input id="cmp-b" placeholder="Session B id" value="' + uiAttr(CMP.b) + '"/>'
    + '<button onclick="cmpGo()">Compare</button><span id="cmp-pick-note" class="dim"></span></div>'
}

function cmpGo() {
  const a = document.getElementById('cmp-a').value.trim(), b = document.getElementById('cmp-b').value.trim()
  if (a && b) location.hash = cmpHref(a, b)
}

async function cmpLoad() {
  if (!CMP.a || !CMP.b) return false
  const key = CMP.a + '|' + CMP.b
  if (CMP.dataKey === key && CMP.data) return false
  const mine = ++CMP.seq
  try {
    const r = await fetch('/api/compare.json?a=' + encodeURIComponent(CMP.a) + '&b=' + encodeURIComponent(CMP.b))
    const body = await r.json()
    if (!r.ok) throw new Error(body && body.error ? body.error : 'HTTP ' + r.status)
    if (mine !== CMP.seq) return false
    CMP.data = body; CMP.dataKey = key; CMP.error = null
  } catch (err) {
    if (mine !== CMP.seq) return false
    CMP.error = err && err.message ? err.message : String(err)
    CMP.data = null
  }
  return true
}

function cmpRender(main, titleEl, metaEl, extra) {
  titleEl.textContent = 'Compare'
  extra.innerHTML = ''
  const d = CMP.data
  metaEl.textContent = !CMP.a || !CMP.b ? 'pick two sessions' : (d ? 'two sessions side by side' : (CMP.error ? 'error' : 'loading\u2026'))
  let html = ''
  if (!CMP.a || !CMP.b) html = cmpForm() + uiEmpty('Pick two sessions: paste their ids above, or click Compare on two sessions in the search results or a session page.')
  else if (CMP.error) html = cmpForm() + '<div class="cf-error" role="alert">Could not compare: ' + escapeHtml(CMP.error) + '</div>'
  else if (d && CMP.list) html = uiListPage(cmpListDef(d))
  else if (d) html = cmpForm() + cmpRenderPage(d)
  else html = '<div class="spinner">Comparing\u2026</div>'
  main.innerHTML = html
}

EXTRA_VIEWS.compare = {
  title: 'Compare',
  readHash(segments, params) {
    CMP.list = segments[0] === 'list' && segments[1] ? decodeURIComponent(segments[1]) : null
    CMP.a = (params.get('a') || '').trim()
    CMP.b = (params.get('b') || '').trim()
  },
  hash() { return cmpHref(CMP.a, CMP.b, CMP.list) },
  load: cmpLoad,
  render: cmpRender,
  pollMs() { return 300000 },
}
`

export const COMPARE_CSS = `
.cmp-head { display: flex; gap: 24px; align-items: baseline; flex-wrap: wrap; margin-bottom: 12px; }
.cmp-form { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; }
.cmp-form input { min-width: 240px; }
.cmp-good { color: var(--green, #1a9d6c); }
.cmp-bad { color: var(--red, #d64545); }
.cmp-link { margin-left: 8px; font-size: 11px; cursor: pointer; }
`
