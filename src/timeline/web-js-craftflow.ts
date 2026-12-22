// Craftflow workflow metrics view (browser JS, SPEC-0028 FR-015): registers EXTRA_VIEWS.craftflow with the shell
// router. Ported from tools/metrics-dashboard/src/App.tsx (workflow half only). The server already filtered and
// aggregated (/api/craftflow-metrics.json?path=a/b&host=all); this file fetches, polls and renders. Every value that
// comes from the server (project paths, workflow ids, agent and phase names, roots) goes through escapeHtml.
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const CRAFTFLOW_JS = String.raw`
const CF = { path: [], list: null, host: 'all', data: null, dataUrl: null, error: null, loading: false, updating: false, inflight: null, seq: 0, renderedSig: null, focusId: null }
const CF_HOSTS = ['all', 'claude-code', 'cursor', 'unknown']
const CF_POLL_MS = 60000
const CF_INSTALL_URL = 'https://craftflow.build-loop.com/'
const CF_ABOUT = 'Craftflow runs your coding agent through structured workflows and logs each one in the project, so you can see time per phase, rework and fix cycles here.'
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
  return uiStat({ label: label, value: value, hint: hint, showHint: true })
}

// entries: [name, number] pairs, largest first.
function cfBars(entries, formatValue) {
  return uiBars(entries.map(e => ({ label: e[0], value: e[1], display: formatValue(e[1]) })))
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

function cfListHref(key) {
  return '#/craftflow/list/' + key + '?path=' + CF.path.map(encodeURIComponent).join('/') + '&host=' + CF.host
}

// The full lists behind "See all", built from the payload already loaded.
function cfListDefs(d) {
  const back = '#/craftflow?path=' + CF.path.map(encodeURIComponent).join('/') + '&host=' + CF.host
  const base = (key, title, rows, cols, text) => ({ key: 'craftflow:' + key + ':' + CF.path.join('/') + ':' + CF.host, title: title, backHref: back, backLabel: 'Craftflow', rows: rows, cols: cols, text: text })
  const txt = (label, f, cls) => ({ label: label, cls: cls, render: r => escapeHtml(f(r)), sort: r => String(f(r) || '') })
  const num = (label, f, fmt) => ({ label: label, align: 'right', render: r => (fmt || String)(f(r)), sort: r => (f(r) === null || f(r) === undefined ? -1 : Number(f(r))) })
  const a = d.aggregate
  const projects = base('projects', 'Craftflow projects', d.projectRows, [txt('Project', p => p.project), num('Workflows', p => p.aggregate.count),
    num('Mean Duration', p => p.aggregate.meanDurationSeconds, cfFmtSeconds), num('Rework Rate', p => p.aggregate.meanReworkRate, cfFmtPct),
    num('Remediations', p => p.aggregate.totalRemediations), num('Stop Failures', p => p.aggregate.totalStopFailures)], p => p.project)
  projects.rowAttrs = p => 'class="cf-clickable" tabindex="0" data-project="' + escapeHtml(p.project) + '" onclick="craftflowOpenProjectNamed(this.dataset.project)" onkeydown="if (event.key === \'Enter\') craftflowOpenProjectNamed(this.dataset.project)"'
  return {
    projects: projects,
    agents: base('agents', 'Agent Invocations', Object.entries(a.agentTotals), [txt('Agent', e => e[0]), num('Invocations', e => e[1])], e => e[0]),
    phases: base('phases', 'Time by Phase', Object.entries(a.phaseTotals), [txt('Phase', e => e[0]), num('Active time', e => e[1], cfFmtSeconds)], e => e[0]),
    workflows: base('workflows', 'Workflows', d.workflows, [txt('Workflow', w => w.workflowUuid, 'cf-mono'), txt('Host', cfHostLabel), txt('Type', w => w.workflowType),
      num('Duration', w => w.durationSeconds, cfFmtSeconds), num('Events', w => w.eventCount), num('Rework', w => w.reworkRate, cfFmtPct),
      num('Remediations', w => w.remediationCount), num('Stop Failures', w => w.stopFailureCount),
      { label: 'Time by Phase', cls: 'cf-phase-cell', render: w => escapeHtml(cfPhaseBreakdown(w)) }], w => w.workflowUuid + ' ' + w.workflowType + ' ' + w.project),
  }
}

function cfProjectsTable(d) {
  return uiPanel({ title: 'By Project (' + d.projectRows.length + ')', actionHtml: uiSeeAll(d.projectRows.length, cfListHref('projects')), hint: 'Same metrics aggregated per project. Click a row to drill in.', html: uiTable([
    { label: 'Project', render: p => escapeHtml(p.project) },
    { label: 'Workflows', render: p => String(p.aggregate.count) },
    { label: 'Mean Duration', render: p => cfFmtSeconds(p.aggregate.meanDurationSeconds) },
    { label: 'Rework Rate', render: p => cfFmtPct(p.aggregate.meanReworkRate) },
    { label: 'Remediations', render: p => String(p.aggregate.totalRemediations) },
    { label: 'Stop Failures', render: p => String(p.aggregate.totalStopFailures) },
  ], d.projectRows, { limit: UI_LIST_LIMIT, rowAttrs: (p, i) => 'class="cf-clickable" tabindex="0" onclick="craftflowOpenProject(' + i + ')" onkeydown="if (event.key === \'Enter\') craftflowOpenProject(' + i + ')"' }) })
}

function cfWorkflowsTable(d) {
  return uiPanel({ title: 'Workflows in ' + d.projectRows[0].project, actionHtml: uiSeeAll(d.workflows.length, cfListHref('workflows')), hint: 'Per-workflow detail, including each workflow own time-by-phase breakdown.', html: uiTable([
    { label: 'Workflow', cls: 'cf-mono', render: w => escapeHtml(w.workflowUuid) },
    { label: 'Host', render: w => escapeHtml(cfHostLabel(w)) },
    { label: 'Type', render: w => escapeHtml(w.workflowType) },
    { label: 'Duration', render: w => cfFmtSeconds(w.durationSeconds) },
    { label: 'Events', render: w => String(w.eventCount) },
    { label: 'Rework', render: w => cfFmtPct(w.reworkRate) },
    { label: 'Remediations', render: w => String(w.remediationCount) },
    { label: 'Stop Failures', render: w => String(w.stopFailureCount) },
    { label: 'Time by Phase', cls: 'cf-phase-cell', render: w => escapeHtml(cfPhaseBreakdown(w)) },
  ], d.workflows, { limit: UI_LIST_LIMIT }) })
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

// What to say when no workflow was found: either sessiontrace may not look for them (project folders are off and no
// scan roots are named), or it looked and found none. Both offer the install link and a re-check.
// inUse (optional): the sessions already show Craftflow agents, skills or commands (craftflow:*), so the card must not
// suggest Craftflow is missing.
function cfEmptyState(d, inUse) {
  const blocked = d && d.rootsSource === 'discovered' && d.projectFolders && d.projectFolders.read === false
  const title = blocked ? 'Craftflow workflow logs are not read yet' : (inUse ? 'No Craftflow workflow logs found' : 'No Craftflow workflows found')
  const seen = inUse ? 'Your sessions already use Craftflow, but its workflow logs (phases, rework, fix cycles) are not shown here. ' : ''
  const why = blocked
    ? seen + 'Craftflow keeps its logs in a .craftflow folder inside each project, and sessiontrace does not look inside project folders unless you allow it. Turn on "Look inside project folders" in Settings, or name the folders to scan (craftflowMetrics.scanRoots in ~/.config/sessiontrace/config.json).'
    : seen + 'None of your recent projects (or their git worktrees) has a .craftflow folder' + (d && d.rootsSource !== 'discovered' ? ' under the scan roots you named' : '') + '.'
  return '<div class="card cf-empty-state" role="status"><h3>' + escapeHtml(title) + '</h3>'
    + '<p>' + escapeHtml(why) + '</p><p class="ui-hint">' + escapeHtml(CF_ABOUT) + '</p>'
    + '<div class="cf-empty-actions">'
    + (inUse ? '' : '<a class="cf-btn primary" href="' + CF_INSTALL_URL + '" target="_blank" rel="noopener">Get Craftflow \u2197</a>')
    + (blocked ? '<a class="cf-btn" href="#/settings">Open Settings</a>' : '')
    + '<button class="cf-btn" onclick="craftflowRefresh()">Check again</button>'
    + '</div></div>'
}

// The page for one payload. Pure (no DOM): the renderer tests run it in a vm with escapeHtml stubbed.
function cfRenderPage(d) {
  if (d.projectsScanned.length === 0 && d.workflows.length === 0 && d.aggregate.count === 0 && CF.path.length === 0) {
    return cfEmptyState(d) + cfNotes(d)
  }
  const a = d.aggregate
  const values = [String(a.count), cfFmtSeconds(a.totalDurationSeconds), cfFmtSeconds(a.meanDurationSeconds), cfFmtSeconds(a.medianDurationSeconds),
    cfFmtPct(a.meanReworkRate), String(a.totalRemediations), String(a.totalStopFailures), String(a.totalAgentInvocations)]
  const agentBars = Object.entries(a.agentTotals).sort((x, y) => y[1] - x[1])
  const phaseBars = Object.entries(a.phaseTotals).sort((x, y) => y[1] - x[1])
  return cfNotes(d) + cfFilters(d)
    + '<p class="cf-host-note">' + escapeHtml(cfHostSplitNote(d.hostCounts)) + '</p>'
    + uiStatRow(CF_CARDS.map((c, i) => cfCard(c[0], values[i], c[1])))
    + '<div class="grid">'
    + uiPanel({ span: 6, title: 'Agent Invocations', actionHtml: uiSeeAll(agentBars.length, cfListHref('agents')), hint: 'How many times each agent role was dispatched, summed across this filter', html: cfBars(agentBars.slice(0, UI_LIST_LIMIT), v => String(v)) })
    + uiPanel({ span: 6, title: 'Time by Phase', actionHtml: uiSeeAll(phaseBars.length, cfListHref('phases')), hint: 'Active agent time per phase (agent_started to agent_completed) - excludes idle and waiting time, summed across this filter', html: cfBars(phaseBars.slice(0, UI_LIST_LIMIT), cfFmtSeconds) })
    + '</div>'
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
  CF.list = null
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
function craftflowOpenProjectNamed(name) {
  const i = CF.data ? CF.data.projectRows.findIndex(p => p.project === name) : -1
  return i >= 0 ? craftflowOpenProject(i) : undefined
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
  let html = CF.list ? '' : '<p class="cf-back"><a class="accent" href="#/workflows">\u2190 Workflows</a></p>'
  if (CF.error) html += '<div class="cf-error" role="alert">' + escapeHtml(CF.error) + (d ? ' (showing the last data that loaded)' : '') + '</div>'
  if (d && CF.list) html += uiListPage(cfListDefs(d)[CF.list])
  else if (d) html += cfRenderPage(d)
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
    CF.list = segments[0] === 'list' && segments[1] ? decodeURIComponent(segments[1]) : null
  },
  hash() {
    return '#/craftflow' + (CF.list ? '/list/' + encodeURIComponent(CF.list) : '') + '?path=' + CF.path.map(encodeURIComponent).join('/') + '&host=' + CF.host
  },
  load: cfLoad,
  render: cfRender,
  pollMs() { return CF_POLL_MS },
}
`
