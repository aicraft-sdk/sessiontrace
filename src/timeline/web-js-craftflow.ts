// Craftflow workflow metrics view (browser JS, SPEC-0028 FR-015): registers EXTRA_VIEWS.craftflow with the shell
// router. Ported from tools/metrics-dashboard/src/App.tsx (workflow half only). The server already filtered and
// aggregated (/api/craftflow-metrics.json?path=a/b&host=all); this file fetches, polls and renders. Every value that
// comes from the server (project paths, workflow ids, agent and phase names, roots) goes through escapeHtml.
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const CRAFTFLOW_JS = String.raw`
const CF = { path: [], host: 'all', data: null, dataUrl: null, error: null, loading: false, updating: false, inflight: null, seq: 0, renderedSig: null, focusId: null }
const CF_HOSTS = ['all', 'claude-code', 'cursor', 'unknown']
const CF_POLL_MS = 60000
const CF_EMPTY = 'No craftflow workflows found. Configure scan roots in ~/.config/sessiontrace/config.json \u2192 craftflowMetrics.scanRoots'
const CF_CARDS = [
  ['Workflows', 'Number of tasks (BUILD/DEBUG/PLAN/REVIEW) in this filter'],
  ['Total Duration', 'Sum of wall-clock time across every workflow shown, start to finish'],
  ['Mean Duration', 'Average wall-clock time per workflow (includes idle/waiting time)'],
  ['Median Duration', 'Typical wall-clock time - less skewed by outliers than the mean'],
  ['Rework Rate', 'Share of review/verify decisions that came back as issues, not clean'],
  ['Remediations', 'Real fix cycles triggered (remediation_created events)'],
  ['Stop Failures', 'Times a workflow hit a hard failure-stop gate'],
  ['Agent Invocations', 'Total number of agent dispatches across these workflows'],
]

function cfFmtSeconds(v) {
  if (v === null || v === undefined) return 'n/a'
  if (v < 60) return Math.round(v) + 's'
  const minutes = v / 60
  if (minutes < 60) return minutes.toFixed(1) + 'm'
  const hours = minutes / 60
  if (hours < 24) return hours.toFixed(1) + 'h'
  return (hours / 24).toFixed(1) + 'd'
}

function cfFmtPct(v) {
  if (v === null || v === undefined) return 'n/a'
  return Math.round(v * 100) + '%'
}

function cfPct(value, max) {
  if (max <= 0) return '0%'
  return Math.round((value / max) * 100) + '%'
}

function cfHostLabel(row) {
  const base = row.hostGuess === 'claude-code' ? 'Claude Code' : row.hostGuess === 'cursor' ? 'Cursor' : 'Unknown'
  if (row.hostGuess === 'unknown') return base
  return base + (row.hostSource === 'explicit' ? ' (confirmed)' : ' (inferred)')
}

function cfHostSplitNote(c) {
  return 'Host split at this scope: Claude Code ' + c['claude-code'] + ', Cursor ' + c.cursor + ', Unknown ' + c.unknown
    + '. Both routers now write an explicit host field on new workflows (labeled confirmed below); workflows created before that fix are labeled inferred'
    + ' - a Cursor label without an event log is a best-effort guess based on the owning project having a confirmed Cursor session at least once, not a certainty.'
}

function cfPhaseBreakdown(row) {
  const entries = Object.entries(row.phaseSeconds || {}).sort((a, b) => b[1] - a[1])
  if (entries.length === 0) return 'n/a'
  const shown = entries.slice(0, 4).map(e => e[0] + ' ' + cfFmtSeconds(e[1]))
  const rest = entries.length - 4
  return shown.join(', ') + (rest > 0 ? ', +' + rest + ' more' : '')
}

function cfUrl() {
  return '/api/craftflow-metrics.json?path=' + encodeURIComponent(CF.path.join('/')) + '&host=' + encodeURIComponent(CF.host) + (typeof cfSinceParam === 'function' ? cfSinceParam() : '')
}

function cfCard(label, value, hint) {
  return '<div class="cf-card"><div class="cf-card-value">' + escapeHtml(value) + '</div><div class="cf-card-label">' + escapeHtml(label)
    + '</div><div class="cf-card-hint">' + escapeHtml(hint) + '</div></div>'
}

function cfBars(entries, formatValue) {
  if (entries.length === 0) return '<p class="cf-empty">No data</p>'
  const max = entries[0][1] > 0 ? entries[0][1] : 1
  return '<div class="cf-bars">' + entries.map(e =>
    '<div class="cf-bar-row"><div class="cf-bar-label">' + escapeHtml(e[0]) + '</div><div class="cf-bar-track"><div class="cf-bar-fill" style="width:'
    + cfPct(e[1], max) + '"></div></div><div class="cf-bar-value">' + escapeHtml(formatValue(e[1])) + '</div></div>').join('') + '</div>'
}

function cfSelect(id, onchange, label, current, options) {
  return '<select id="' + id + '" aria-label="' + escapeHtml(label) + '" onchange="' + onchange + '">'
    + options.map(o => '<option value="' + escapeHtml(o[0]) + '"' + (o[0] === current ? ' selected' : '') + '>' + escapeHtml(o[1]) + '</option>').join('') + '</select>'
}

function cfFilters(d) {
  const parts = []
  for (let level = 0; level < d.levels.length; level++) {
    const opts = [['', 'All (level ' + (level + 1) + ')']].concat(d.levels[level].map(o => [o, o]))
    parts.push(cfSelect('cf-level-' + level, 'craftflowSetLevel(' + level + ', this.value)', 'Folder level ' + (level + 1), CF.path[level] || '', opts))
  }
  const hc = d.hostCounts
  parts.push(cfSelect('cf-host', 'craftflowSetHost(this.value)', 'Host', CF.host, [
    ['all', 'All hosts'],
    ['claude-code', 'Claude Code only (' + hc['claude-code'] + ')'],
    ['cursor', 'Cursor only (' + hc.cursor + ')'],
    ['unknown', 'Unknown only (' + hc.unknown + ')'],
  ]))
  if (CF.path.length > 0) parts.push('<button id="cf-clear" class="cf-btn" onclick="craftflowClear()">Clear folder filters</button>')
  return '<div class="cf-filters">' + parts.join('') + '</div>'
}

function cfProjectsTable(d) {
  const rows = d.projectRows.map((p, i) => {
    const a = p.aggregate
    return '<tr class="cf-clickable" tabindex="0" onclick="craftflowOpenProject(' + i + ')" onkeydown="if (event.key === \'Enter\') craftflowOpenProject(' + i + ')"><td>' + escapeHtml(p.project)
      + '</td><td>' + a.count + '</td><td>' + cfFmtSeconds(a.meanDurationSeconds) + '</td><td>' + cfFmtPct(a.meanReworkRate)
      + '</td><td>' + a.totalRemediations + '</td><td>' + a.totalStopFailures + '</td></tr>'
  }).join('')
  return '<div class="cf-panel"><h2>By Project (' + d.projectRows.length + ')</h2><p class="cf-hint">Same metrics aggregated per project. Click a row to drill in.</p>'
    + '<table><thead><tr><th>Project</th><th>Workflows</th><th>Mean Duration</th><th>Rework Rate</th><th>Remediations</th><th>Stop Failures</th></tr></thead><tbody>'
    + rows + '</tbody></table></div>'
}

function cfWorkflowsTable(d) {
  const rows = d.workflows.map(w =>
    '<tr><td class="cf-mono">' + escapeHtml(w.workflowUuid) + '</td><td>' + escapeHtml(cfHostLabel(w)) + '</td><td>' + escapeHtml(w.workflowType)
    + '</td><td>' + cfFmtSeconds(w.durationSeconds) + '</td><td>' + w.eventCount + '</td><td>' + cfFmtPct(w.reworkRate) + '</td><td>' + w.remediationCount
    + '</td><td>' + w.stopFailureCount + '</td><td class="cf-phase-cell">' + escapeHtml(cfPhaseBreakdown(w)) + '</td></tr>').join('')
  return '<div class="cf-panel"><h2>Workflows in ' + escapeHtml(d.projectRows[0].project) + '</h2>'
    + '<p class="cf-hint">Per-workflow detail, including each workflow own time-by-phase breakdown.</p>'
    + '<table><thead><tr><th>Workflow</th><th>Host</th><th>Type</th><th>Duration</th><th>Events</th><th>Rework</th><th>Remediations</th><th>Stop Failures</th><th>Time by Phase</th></tr></thead><tbody>'
    + rows + '</tbody></table></div>'
}

const CF_TRUNCATED = {
  directories: 'the directory budget was reached before every folder was visited',
  time: 'the time budget was reached before the scan finished',
  bytes: 'the read budget was reached before every workflow file was read',
  aborted: 'the scan was stopped (it ran past the collection timeout)',
}
const CF_IGNORED_SOURCES = {
  'env-roots': 'TOKENTRACKER_CRAFTFLOW_ROOTS',
  'env-exclude': 'TOKENTRACKER_CRAFTFLOW_EXCLUDE',
  'config-roots': 'config craftflowMetrics.scanRoots',
  'config-exclude': 'config craftflowMetrics.exclude',
  config: 'config craftflowMetrics',
}
const CF_MAX_IGNORED_SHOWN = 10

function cfNotes(d) {
  const notes = []
  const dg = d.diagnostics || {}
  const list = k => (Array.isArray(dg[k]) ? dg[k] : [])
  const count = k => (typeof dg[k] === 'number' ? dg[k] : 0)
  if (dg.truncated && dg.truncated.reason) {
    notes.push('Incomplete result: ' + (CF_TRUNCATED[dg.truncated.reason] || 'a scan limit was reached') + '. Narrow the scan roots or exclude large folders.')
  }
  if (d.missingRoots && d.missingRoots.length) notes.push('Scan roots that do not exist: ' + d.missingRoots.join(', '))
  if (list('unmatchedExcludes').length) notes.push('Exclude entries that matched no folder: ' + list('unmatchedExcludes').join(', '))
  const ignored = Array.isArray(d.ignoredEntries) ? d.ignoredEntries : []
  ignored.slice(0, CF_MAX_IGNORED_SHOWN).forEach(e => {
    notes.push('Ignored ' + (CF_IGNORED_SOURCES[e.source] || e.source) + ' entry ' + e.entry + ': ' + e.reason)
  })
  if (ignored.length > CF_MAX_IGNORED_SHOWN) notes.push('and ' + (ignored.length - CF_MAX_IGNORED_SHOWN) + ' more ignored entries')
  if (list('unreadableDirs').length) notes.push('Folders that could not be read: ' + list('unreadableDirs').length)
  if (list('skippedFiles').length) notes.push('Workflow files skipped (too large, not a regular file or unreadable): ' + list('skippedFiles').length)
  if (list('invalidContent').length) notes.push('Workflow files with invalid content (non-text fields are normalized, unparseable files are left out): ' + list('invalidContent').length)
  if (list('outsideRoot').length) notes.push('Projects skipped because their workflows folder links outside the scan root: ' + list('outsideRoot').length)
  if (count('inaccessibleDirs')) notes.push('Folders without permission: ' + count('inaccessibleDirs'))
  if (count('linkedDirs')) notes.push('Linked folders not followed: ' + count('linkedDirs'))
  if (count('duplicateWorkflowDirs')) notes.push('Duplicate workflow folders skipped: ' + count('duplicateWorkflowDirs'))
  return notes.map(n => '<p class="cf-note">' + escapeHtml(n) + '</p>').join('')
}

// Filter bar for when there is no payload to take the folder options from (a failed load): the chosen path as text,
// the host select and the clear button, so a bad filter can always be undone.
function cfFallbackFilters() {
  const parts = []
  if (CF.path.length > 0) parts.push('<span class="cf-path">Folder filter: ' + escapeHtml(CF.path.join(' / ')) + '</span>')
  parts.push(cfSelect('cf-host', 'craftflowSetHost(this.value)', 'Host', CF.host, [
    ['all', 'All hosts'], ['claude-code', 'Claude Code only'], ['cursor', 'Cursor only'], ['unknown', 'Unknown only'],
  ]))
  if (CF.path.length > 0) parts.push('<button id="cf-clear" class="cf-btn" onclick="craftflowClear()">Clear folder filters</button>')
  return '<div class="cf-filters">' + parts.join('') + '</div>'
}

// The page for one payload. Pure (no DOM): the renderer tests run it in a vm with escapeHtml stubbed.
function cfRenderPage(d) {
  if (d.projectsScanned.length === 0 && d.workflows.length === 0 && d.aggregate.count === 0 && CF.path.length === 0) {
    return '<div class="cf-empty-state"><p>' + escapeHtml(CF_EMPTY) + '</p>' + cfNotes(d) + '</div>'
  }
  const a = d.aggregate
  const values = [String(a.count), cfFmtSeconds(a.totalDurationSeconds), cfFmtSeconds(a.meanDurationSeconds), cfFmtSeconds(a.medianDurationSeconds),
    cfFmtPct(a.meanReworkRate), String(a.totalRemediations), String(a.totalStopFailures), String(a.totalAgentInvocations)]
  const agentBars = Object.entries(a.agentTotals).sort((x, y) => y[1] - x[1])
  const phaseBars = Object.entries(a.phaseTotals).sort((x, y) => y[1] - x[1])
  return cfNotes(d) + cfFilters(d)
    + '<p class="cf-host-note">' + escapeHtml(cfHostSplitNote(d.hostCounts)) + '</p>'
    + '<div class="cf-cards">' + CF_CARDS.map((c, i) => cfCard(c[0], values[i], c[1])).join('') + '</div>'
    + '<div class="cf-panels"><div class="cf-panel"><h2>Agent Invocations</h2><p class="cf-hint">How many times each agent role was dispatched, summed across this filter</p>'
    + cfBars(agentBars, v => String(v)) + '</div>'
    + '<div class="cf-panel"><h2>Time by Phase</h2><p class="cf-hint">Active agent time per phase (agent_started to agent_completed) - excludes idle and waiting time, summed across this filter</p>'
    + cfBars(phaseBars, cfFmtSeconds) + '</div></div>'
    + (d.projectRows.length === 1 ? cfWorkflowsTable(d) : cfProjectsTable(d))
}

function cfFetch(url) {
  if (CF.inflight && CF.inflight.url === url) return CF.inflight.promise
  const promise = fetch(url).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status)
    return r.json()
  })
  const entry = { url: url, promise: promise }
  CF.inflight = entry
  const clear = () => { if (CF.inflight === entry) CF.inflight = null }
  promise.then(clear, clear)
  return promise
}

function cfSig() {
  return JSON.stringify([CF.dataUrl, CF.error, CF.loading, CF.updating, CF.data], (k, v) => (k === 'generatedAt' ? undefined : v))
}

// Resolves to false when a background poll left everything as it was (the shell then skips the re-render).
async function cfLoad(isBackground) {
  const mine = ++CF.seq
  if (!isBackground) {
    if (!CF.data) { CF.loading = true; render() }
    else if (CF.dataUrl !== cfUrl()) { CF.updating = true; render() }
  }
  try {
    const url = cfUrl()
    const data = await cfFetch(url)
    if (mine !== CF.seq) return false
    CF.data = data; CF.dataUrl = url; CF.error = null
  } catch (err) {
    if (mine !== CF.seq) return false
    CF.error = 'Could not load craftflow metrics: ' + (err && err.message ? err.message : String(err))
    // Data for other filters must not stay on screen under the new filter controls: drop it. A failed poll for the
    // very same filters keeps its last good data (marked as such in the page).
    if (CF.dataUrl !== cfUrl()) { CF.data = null; CF.dataUrl = null }
    console.error(err)
  } finally {
    if (mine === CF.seq) { CF.loading = false; CF.updating = false }
  }
  return !isBackground || cfSig() !== CF.renderedSig
}

function cfGo(focusId) {
  CF.focusId = focusId || null
  setHash(); return loadAndRender()
}

function craftflowSetLevel(level, value) {
  const next = CF.path.slice(0, level)
  if (value) next.push(value)
  CF.path = next
  return cfGo('cf-level-' + level)
}
function craftflowSetHost(value) {
  CF.host = CF_HOSTS.indexOf(value) >= 0 ? value : 'all'
  if (typeof syncProviderFromCraftflow === 'function') syncProviderFromCraftflow()
  return cfGo('cf-host')
}
function craftflowClear() {
  CF.path = []
  return cfGo('cf-host')
}
function craftflowOpenProject(i) {
  const row = CF.data && CF.data.projectRows[i]
  if (!row) return
  CF.path = row.project === '.' ? [] : row.project.split('/')
  return cfGo(null)
}
function craftflowRefresh() {
  CF.focusId = 'cf-refresh'
  return loadAndRender()
}

function cfRestoreFocus() {
  const id = CF.focusId
  CF.focusId = null
  if (!id || typeof document === 'undefined' || typeof document.getElementById !== 'function') return
  const el = document.getElementById(id)
  if (el && typeof el.focus === 'function') el.focus()
}

function cfRender(main, titleEl, metaEl, extra) {
  titleEl.textContent = 'Craftflow'
  const d = CF.data
  const busy = CF.loading || CF.updating
  extra.innerHTML = '<button id="cf-refresh" class="cf-btn" onclick="craftflowRefresh()"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Refreshing...' : 'Refresh') + '</button>'
  if (d) {
    const src = d.rootsSource === 'env' ? 'env' : d.rootsSource === 'config' ? 'config' : 'work log projects'
    metaEl.textContent = d.aggregate.count + ' workflows - roots: ' + src + (d.roots.length ? ' (' + d.roots.length + ')' : '') + ' - updated ' + new Date(d.generatedAt).toLocaleTimeString()
  } else {
    metaEl.textContent = CF.error ? 'error' : 'loading...'
  }
  let html = ''
  if (CF.error) html += '<div class="cf-error" role="alert">' + escapeHtml(CF.error) + (d ? ' (showing the last data that loaded)' : '') + '</div>'
  if (d) html += cfRenderPage(d)
  else if (CF.error) html += cfFallbackFilters()
  else html += '<div class="spinner">Loading...</div>'
  main.innerHTML = html
  CF.renderedSig = cfSig()
  cfRestoreFocus()
}

EXTRA_VIEWS.craftflow = {
  title: 'Craftflow',
  readHash(segments, params) {
    const p = (params.get('path') || '').split('/').filter(s => s !== '')
    CF.path = p.some(s => s === '.' || s === '..') ? [] : p
    CF.host = CF_HOSTS.indexOf(params.get('host')) >= 0 ? params.get('host') : 'all'
  },
  hash() {
    return '#/craftflow?path=' + CF.path.map(encodeURIComponent).join('/') + '&host=' + CF.host
  },
  load: cfLoad,
  render: cfRender,
  pollMs() { return CF_POLL_MS },
}
`
