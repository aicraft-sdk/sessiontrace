// Cross-session search view (browser JS): a search box in the sidebar, a results page at #/search?q=, and the full
// list behind "See all". Results come from /api/session-search.json, which follows the topbar PERIOD / PROVIDER filters.
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const SEARCH_JS = String.raw`
const SR = { q: '', data: null, dataUrl: null, error: null, list: false, seq: 0 }

function srUrl() {
  return '/api/session-search.json?q=' + encodeURIComponent(SR.q) + '&period=' + encodeURIComponent(STATE.period) + '&provider=' + encodeURIComponent(STATE.provider)
}

function srQuery() { return '?q=' + encodeURIComponent(SR.q) + '&period=' + encodeURIComponent(STATE.period) + '&provider=' + encodeURIComponent(STATE.provider) }

// Runs from the sidebar box: Enter opens the results page for the text.
function srSubmit(text) {
  const q = String(text || '').trim()
  if (q.length < 2) return
  SR.q = q; SR.list = false; SR.data = null; SR.error = null
  location.hash = '#/search' + srQuery()
}

function srHitHtml(h) {
  const label = h.kind === 'tool' ? 'tool' : h.kind + (h.tool ? ' ' + h.tool : '')
  return '<div class="sr-hit"><span class="badge">' + escapeHtml(label) + '</span> ' + escapeHtml(h.text) + '</div>'
}

function srCols() {
  return [
    { label: 'session', render: s => '<a class="accent" href="#/timeline/' + encodeURIComponent(s.sessionId) + '"><code>' + escapeHtml(shortSession(s.sessionId)) + '</code></a> <span class="dim">' + escapeHtml(s.provider) + '</span> <a class="accent cmp-link" onclick="cmpPick(this,\'' + escapeHtml(s.sessionId) + '\')">Compare</a>', sort: s => s.sessionId },
    { label: 'project', render: s => escapeHtml(shortProject(s.cwd || s.projectId)), sort: s => s.cwd || s.projectId },
    { label: 'last active', cls: 'ts', render: s => fmtDate(s.lastTs), sort: s => s.lastTs },
    { label: 'matches', align: 'right', render: s => String(s.matches), sort: s => s.matches },
    { label: 'first hits', render: s => s.hits.map(srHitHtml).join('') },
  ]
}

function srListDef(d) {
  return { key: 'search:' + SR.q + ':' + STATE.period + ':' + STATE.provider, title: 'Sessions matching "' + SR.q + '"', backHref: '#/search' + srQuery(), backLabel: 'Search',
    rows: d.sessions, cols: srCols(), text: s => s.sessionId + ' ' + (s.cwd || s.projectId) }
}

function srRenderPage(d) {
  const note = d.truncated ? '<div class="diagnostic-banner">Stopped before every session was read (' + d.scanned + ' of ' + d.candidates + '). Narrow the period or provider to search the rest.</div>' : ''
  const body = d.sessions.length === 0
    ? uiEmpty('No session in ' + scopeLabel() + ' mentions "' + SR.q + '" (' + d.scanned + ' searched).')
    : uiTable(srCols(), d.sessions, { limit: UI_LIST_LIMIT })
  return note + '<div class="grid">' + uiPanel({ span: 12, title: d.sessions.length + (d.sessions.length === 1 ? ' session mentions "' : ' sessions mention "') + SR.q + '"',
    actionHtml: uiSeeAll(d.sessions.length, '#/search/list' + srQuery()),
    hint: 'Prompts, tool calls and tool output, newest sessions first. Secrets are hidden from the snippets.', html: body }) + '</div>'
}

async function srLoad() {
  if (SR.q.length < 2) return false
  const mine = ++SR.seq
  const url = srUrl()
  if (SR.dataUrl === url && SR.data) return false
  try {
    const r = await fetch(url)
    const body = await r.json()
    if (!r.ok) throw new Error(body && body.error ? body.error : 'HTTP ' + r.status)
    if (mine !== SR.seq) return false
    SR.data = body; SR.dataUrl = url; SR.error = null
  } catch (err) {
    if (mine !== SR.seq) return false
    SR.error = err && err.message ? err.message : String(err)
    SR.data = null
  }
  return true
}

function srRender(main, titleEl, metaEl, extra) {
  titleEl.textContent = 'Search'
  extra.innerHTML = ''
  const d = SR.data
  metaEl.textContent = SR.q.length < 2 ? 'type at least 2 characters' : (d ? scopeLabel() + ' \u00b7 ' + d.scanned + ' sessions searched' : (SR.error ? 'error' : 'searching\u2026'))
  let html = ''
  if (SR.q.length < 2) html = uiEmpty('Type at least two characters in the search box to find text across your sessions.')
  else if (SR.error) html = '<div class="cf-error" role="alert">Search failed: ' + escapeHtml(SR.error) + '</div>'
  else if (d && SR.list) html = uiListPage(srListDef(d))
  else if (d) html = srRenderPage(d)
  else html = '<div class="spinner">Searching\u2026</div>'
  main.innerHTML = html
}

EXTRA_VIEWS.search = {
  title: 'Search',
  readHash(segments, params) {
    SR.list = segments[0] === 'list'
    SR.q = (params.get('q') || '').trim()
    if (params.get('period')) STATE.period = params.get('period')
    if (params.get('provider')) STATE.provider = params.get('provider')
    const box = document.getElementById('search-box')
    if (box && box.value !== SR.q) box.value = SR.q
  },
  hash() { return '#/search' + (SR.list ? '/list' : '') + srQuery() },
  load: srLoad,
  render: srRender,
  pollMs() { return 300000 },
}
`

export const SEARCH_CSS = `
.sidebar-search { margin: 0 10px 8px; }
.sidebar-search input { width: 100%; box-sizing: border-box; padding: 7px 10px; font: inherit; color: var(--fg); background: var(--bg-2, #fff); border: 1px solid var(--border); border-radius: var(--radius-sm); }
.sidebar-search input:focus { outline: none; border-color: var(--accent); }
.sr-hit { font-size: 12px; color: var(--dim); overflow-wrap: anywhere; margin: 2px 0; }
.sr-hit .badge { margin-right: 4px; }
.dim { color: var(--dim); }
`
