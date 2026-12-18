// Alerts view (browser JS): #/alerts. The rules you set (add, remove, send a test), and the alerts that fired
// recently, 8 rows with a "See all" page. Data and changes go through /api/alerts/* on this machine; the page only
// offers notifications that stay local (a desktop notification or a log line).
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const ALERTS_JS = String.raw`
const AL = { data: null, error: null, msg: '', busy: false, list: false, form: { name: '', metric: 'session_cost', threshold: '5', notify: 'desktop', cooldown: '60' }, fp: '' }

function alMetric(m) {
  return ((AL.data && AL.data.metrics) || []).find(x => x.metric === m) || { label: m, unit: 'usd', hint: '' }
}

function alValue(metric, v) { return alMetric(metric).unit === 'count' ? String(Math.round(v)) : fmtCost(v) }

function alPost(path, body) {
  AL.busy = true; AL.msg = ''; AL.error = null; render()
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(r => r.json().then(j => ({ ok: r.ok, body: j })))
    .then(r => {
      if (!r.ok) throw new Error(r.body && r.body.error || 'request failed')
      if (r.body && r.body.rules) AL.data = r.body
      return r.body
    })
    .catch(e => { AL.error = String(e && e.message || e) })
    .finally(() => { AL.busy = false; render() })
}

function alAdd() {
  const v = id => document.getElementById(id)
  const threshold = Number(v('al-threshold').value)
  AL.form = { name: v('al-name').value, metric: v('al-metric').value, threshold: v('al-threshold').value, notify: v('al-notify').value, cooldown: v('al-cooldown').value }
  alPost('/api/alerts/add', { name: v('al-name').value, metric: v('al-metric').value, threshold: threshold, notify: v('al-notify').value, cooldownMins: Number(v('al-cooldown').value) })
    .then(() => { if (!AL.error) { AL.msg = 'Rule added.'; AL.form.name = '' } })
}
function alRemove(id) { alPost('/api/alerts/remove', { id: id }).then(() => { if (!AL.error) AL.msg = 'Rule removed.' }) }
function alTest(id) { alPost('/api/alerts/test', { id: id }).then(r => { if (!AL.error && r) AL.msg = 'Test notification sent.' }) }

function alRuleLimit(r) { return alMetric(r.metric).unit === 'count' ? 'more than ' + r.threshold : 'over ' + fmtCost(r.threshold) }

function alRulesPanel(d) {
  const rows = uiTable([
    { label: 'name', render: r => escapeHtml(r.name) },
    { label: 'when', render: r => escapeHtml(alMetric(r.metric).label + ' ' + alRuleLimit(r)) },
    { label: 'notify', render: r => escapeHtml(r.notify) },
    { label: 'cooldown', align: 'right', render: r => r.cooldownMins + ' min' },
    { label: '', align: 'right', render: r => '<button onclick="alTest(\'' + escapeHtml(r.id) + '\')"' + (r.notify === 'webhook' ? ' disabled title="Test webhook rules with the CLI"' : '') + '>Test</button> <button onclick="alRemove(\'' + escapeHtml(r.id) + '\')">Remove</button>' },
  ], d.rules, { empty: 'No rules yet. Add one below, or run sessiontrace alerts add.' })
  const metrics = d.metrics.map(m => '<option value="' + escapeHtml(m.metric) + '"' + (m.metric === AL.form.metric ? ' selected' : '') + ' title="' + escapeHtml(m.hint) + '">' + escapeHtml(m.label) + '</option>').join('')
  const form = '<div class="al-form">'
    + '<input id="al-name" placeholder="Name, e.g. big session" maxlength="80" value="' + escapeHtml(AL.form.name) + '"/>'
    + '<select id="al-metric">' + metrics + '</select>'
    + '<input id="al-threshold" type="number" min="0" step="any" value="' + escapeHtml(AL.form.threshold) + '" title="USD for cost metrics, a count for retry loops"/>'
    + '<select id="al-notify"><option value="desktop"' + (AL.form.notify === 'desktop' ? ' selected' : '') + '>desktop notification</option><option value="log"' + (AL.form.notify === 'log' ? ' selected' : '') + '>log line only</option></select>'
    + '<input id="al-cooldown" type="number" min="0" step="1" value="' + escapeHtml(AL.form.cooldown) + '" title="Minutes before the same rule can alert again"/>'
    + '<button class="primary" onclick="alAdd()"' + (AL.busy ? ' disabled' : '') + '>Add rule</button></div>'
  return uiPanel({ span: 12, title: 'Rules', hint: 'Checked as your agents work, once per session per cooldown. Nothing leaves this machine.', html: rows + form })
}

function alHistoryCols() {
  return [
    { label: 'when', cls: 'ts', render: e => fmtDate(e.ts), sort: e => e.ts },
    { label: 'rule', render: e => escapeHtml(e.name), sort: e => e.name },
    { label: 'value', align: 'right', render: e => escapeHtml(alValue(e.metric, e.value) + ' (limit ' + alValue(e.metric, e.threshold) + ')'), sort: e => e.value },
    { label: 'session', render: e => e.sessionId ? '<a class="accent" href="#/timeline/' + encodeURIComponent(e.sessionId) + '"><code>' + escapeHtml(shortSession(e.sessionId)) + '</code></a>' : '<span class="dim">\u2014</span>', sort: e => e.sessionId || '' },
  ]
}

function alRender(main, titleEl, metaEl, extra) {
  titleEl.textContent = 'Alerts'
  extra.innerHTML = ''
  const d = AL.data
  metaEl.textContent = d ? d.rules.length + (d.rules.length === 1 ? ' rule' : ' rules') + ' \u00b7 ' + d.history.length + ' fired recently' : (AL.error ? 'error' : 'loading\u2026')
  let html = ''
  if (AL.error) html += '<div class="cf-error" role="alert">' + escapeHtml(AL.error) + '</div>'
  if (!d) { main.innerHTML = html || '<div class="spinner">Loading\u2026</div>'; return }
  if (AL.list) {
    main.innerHTML = html + uiListPage({ key: 'alerts:history', title: 'Alerts that fired', backHref: '#/alerts', backLabel: 'Alerts', rows: d.history, cols: alHistoryCols(), text: e => e.name + ' ' + (e.sessionId || '') })
    return
  }
  html += AL.msg ? '<div class="settings-msg">' + escapeHtml(AL.msg) + '</div>' : ''
  html += '<div class="grid">' + alRulesPanel(d)
    + uiPanel({ span: 12, title: 'Fired recently', actionHtml: uiSeeAll(d.history.length, '#/alerts/list'),
        html: uiTable(alHistoryCols(), d.history, { limit: UI_LIST_LIMIT, empty: 'Nothing has fired yet.' }) })
    + '</div>'
  main.innerHTML = html
}

async function alLoad() {
  try {
    const r = await fetch('/api/alerts/status.json')
    const body = await r.json()
    if (!r.ok) throw new Error(body && body.error ? body.error : 'HTTP ' + r.status)
    const fp = JSON.stringify(body)
    const changed = fp !== AL.fp || AL.error !== null
    AL.data = body; AL.error = null; AL.fp = fp
    return changed
  } catch (err) {
    AL.error = err && err.message ? err.message : String(err)
    return true
  }
}

EXTRA_VIEWS.alerts = {
  title: 'Alerts',
  readHash(segments) { AL.list = segments[0] === 'list'; AL.msg = '' },
  hash() { return '#/alerts' + (AL.list ? '/list' : '') },
  load() { return AL.busy ? Promise.resolve(false) : alLoad() },
  render: alRender,
  pollMs() { return 15000 },
}
`

export const ALERTS_CSS = `
.al-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
.al-form input[type=number] { width: 90px; }
.al-form input[id=al-name] { min-width: 200px; }
.ui-table button { background: var(--bg-3); color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: 3px 10px; cursor: pointer; font: inherit; font-size: 12px; }
.ui-table button:disabled { opacity: .5; cursor: default; }
`
