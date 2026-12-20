// Embedded client-side JS — vanilla, no bundler. Kept in its own
// module so server-html.ts stays under the AGENTS.md 500-LOC cap.
// Tracker-side renderers live in web-js-tracker.ts (the file would
// otherwise blow past 500 LOC); the two strings are concatenated at
// emit time and run as a single <script> block.
import { TRACKER_JS } from './web-js-tracker.js'
import { TRACKER_CHART_JS } from './web-js-tracker-chart.js'
import { UI_JS } from './web-js-ui.js'
import { SHELL_JS } from './web-js-shell.js'
import { LOAD_JS } from './web-js-load.js'
import { FILTERS_JS } from './web-js-filters.js'
import { WORKLOG_JS } from './web-js-worklog.js'
import { WORKLOG_DAY_JS } from './web-js-worklog-day.js'
import { WORKLOG_WEEK_JS } from './web-js-worklog-week.js'
import { WORKLOG_INSIGHTS_JS } from './web-js-worklog-insights.js'
import { CRAFTFLOW_JS } from './web-js-craftflow.js'
import { WORKFLOWS_JS } from './web-js-workflows.js'
import { SEARCH_JS } from './web-js-search.js'; import { COMPARE_JS } from './web-js-compare.js'; import { ALERTS_JS } from './web-js-alerts.js'
import { SETTINGS_JS } from './web-js-settings.js'
import { TIMELINE_JS } from './web-js-timeline.js'
import { TIMELINE_DIAGRAM_JS } from './web-js-timeline-diagram.js'
import { TIMELINE_COST_JS } from './cost-attribution.js'
import { TIMELINE_ANOMALIES_JS } from './anomalies.js'
import { TIMELINE_MERGE_JS } from './web-js-timeline-merge.js'
import { TIMELINE_ROI_JS } from './web-js-timeline-roi.js'
import { TIMELINE_REPLAY_JS } from './web-js-timeline-replay.js'
import { TIMELINE_DIFF_JS } from './diff.js'
import { TIMELINE_DIFF_JS_RENDER } from './web-js-timeline-diff.js'
import { TIMELINE_SUMMARY_JS } from '../ai/summary.js'
import { TIMELINE_CULL_JS } from './web-js-timeline-cull.js'
import { TIMELINE_CONTROLS_JS } from './web-js-timeline-controls.js'; import { TIMELINE_STEPS_JS } from './web-js-timeline-steps.js'
import { TIMELINE_SEARCH_JS } from './web-js-timeline-search.js'
import { TIMELINE_DEBUG_JS } from './web-js-timeline-debug.js'

export const JS = String.raw`
const COLORS = {
  Read: 'var(--c-Read)', Edit: 'var(--c-Edit)', Write: 'var(--c-Write)',
  Bash: 'var(--c-Bash)', BashOutput: 'var(--c-Bash)',
  Grep: 'var(--c-Grep)', Glob: 'var(--c-Glob)',
  Task: 'var(--c-Task)', Agent: 'var(--c-Task)',
  WebFetch: 'var(--c-Web)', WebSearch: 'var(--c-Web)',
  TodoWrite: 'var(--c-Todo)', NotebookEdit: 'var(--c-Edit)',
  TaskCreate: 'var(--c-Todo)', TaskUpdate: 'var(--c-Todo)', TaskList: 'var(--c-Todo)', TaskGet: 'var(--c-Todo)',
}
function colorFor(toolName, hookType) {
  if (toolName && COLORS[toolName]) return COLORS[toolName]
  if (toolName && toolName.startsWith('mcp__')) return 'var(--c-Mcp)'
  if (hookType === 'SessionStart') return 'var(--c-Session)'
  if (hookType === 'Stop' || hookType === 'StopFailure') return 'var(--c-Stop)'
  if (hookType === 'SessionEnd') return 'var(--c-Session)'
  if (hookType === 'SubagentStart' || hookType === 'SubagentStop') return 'var(--c-Task)'
  if (hookType === 'PreCompact' || hookType === 'PostCompact') return 'var(--c-Todo)'
  if (hookType === 'Notification') return 'var(--c-Web)'
  return 'var(--dim)'
}
function fmtTime(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '--:--:--'
  return d.toLocaleTimeString(undefined, { hour12: false })
}
function fmtDate(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
         d.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit' })
}
function fmtDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return '–'
  if (ms < 60_000) return Math.round(ms / 1000) + 's'
  if (ms < 3600_000) return Math.round(ms / 60_000) + 'm'
  if (ms < 86_400_000) return (ms / 3600_000).toFixed(1) + 'h'
  return Math.round(ms / 86_400_000) + 'd ago'
}
function relAge(iso, now = Date.now()) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  return fmtDuration(now - t)
}
function fmtCost(n) {
  if (n == null) return '–'
  if (n < 0.005) return '$' + n.toFixed(4)
  if (n < 0.5)   return '$' + n.toFixed(3)
  return '$' + n.toFixed(2)
}
function fmtTokens(n) {
  if (n == null) return '–'
  if (n >= 999950) return (n / 1e6).toFixed(1) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(n)
}
function summarize(e) {
  if (e.hookType === 'SessionStart') return e.sessionSource ? 'session start (' + e.sessionSource + ')' : 'session start'
  if (e.hookType === 'Stop') return 'stop'
  if (e.hookType === 'UserPromptSubmit') return e.prompt || ''
  const life = lifecycleSummary(e)
  if (life !== null) return life
  return e.toolInput || e.toolOutput || ''
}
// One line for the lifecycle events (subagents, compaction, API-error stops, notifications, session end), or null.
function lifecycleSummary(e) {
  const tail = (t) => (e.detail ? t + ': ' + e.detail : t)
  const paren = (t, v) => (v ? t + ' (' + v + ')' : t)
  switch (e.hookType) {
    case 'SubagentStart': return paren('subagent start', e.agentType)
    case 'SubagentStop': return tail(paren('subagent done', [e.agentType, e.reason].filter(Boolean).join(', ')))
    case 'PreCompact': {
      const c = e.context
      const ctx = c && c.tokens ? fmtTokens(c.tokens) + (c.windowSize ? ' / ' + fmtTokens(c.windowSize) : '') + ' tokens' : ''
      return paren('compaction starting', [e.reason, ctx].filter(Boolean).join(', '))
    }
    case 'PostCompact': return tail(paren('compacted', e.reason))
    case 'SessionEnd': return tail(paren('session end', e.reason))
    case 'StopFailure': return tail(e.reason && e.reason !== 'error' ? 'stopped on API error ' + e.reason : 'stopped on an error')
    case 'Notification': return tail(e.reason || 'notification')
    case 'AgentResponse': return e.detail || 'agent response'
    default: return null
  }
}
function shortSession(s) { return s ? (s.length <= 8 ? s : s.slice(-8)) : '------' }
function shortProject(p) { if (!p) return ''; const parts = p.replace(/^-/, '').split('-').filter(Boolean); return parts.slice(-3).join('/') }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])) }

let STATE = {
  period: 'week', provider: 'all', view: 'tracker',
  // Tracker sub-pages: 'dashboard' (default), 'sessions' (index),
  // 'session' (detail with selectedTrackerSession).
  trackerSubPage: 'dashboard', selectedTrackerSession: null, trackerList: null,
  // Timeline routing: when selectedSession is null we render the
  // sessions table; when set, we render the single-session detail
  // (diagram or list per timelineMode).
  selectedSession: null, timelineMode: 'diagram',
  // Pagination: timeline sessions list + tracker sessions index +
  // tracker detail per-table (models/tools/mcp/bash/categories).
  sessionsPage: 0, trackerSessionsPage: 0,
  trackerModelsPage: 0, trackerToolsPage: 0, trackerMcpPage: 0,
  trackerBashPage: 0, trackerCatsPage: 0,
  // Loading + parse-progress (Phase B Change A): set true while
  // loadAndRender awaits a fetch; parsePercent is fed by the
  // /api/parse-progress SSE stream while it's open.
  loading: false, loadingMsg: '', parsePercent: null,
  // The last foreground load's error (web-js-load.ts draws it), and the recent window a too-big session is open for.
  loadError: null, sessionWindow: null, sessionWindowFor: null,
}
// Extra-view registry: additional top-level views (e.g. work log) plug in here
// instead of editing the router. Each view v = { title: string,
// readHash(segments, params), hash(): string, load(isBackground): Promise<void>,
// render(main, titleEl, metaEl, extraEl): void, pollMs(): number }.
// Null prototype: hash segments like #/constructor or #/toString must not resolve to Object.prototype members.
const EXTRA_VIEWS = Object.create(null)
const PAGE_SIZE = 25
const PD = 10  // detail-table page size for tracker session detail tables
function paginate(arr, page, size) {
  if (!Array.isArray(arr)) return []
  var start = page * size
  return arr.slice(start, start + size)
}
function paginatorBar(total, page, size, prevExpr, nextExpr) {
  var pages = Math.max(1, Math.ceil(total / size))
  var pageNum = Math.min(Math.max(0, page), pages - 1)
  var prevDisabled = pageNum <= 0 ? ' disabled' : ''
  var nextDisabled = pageNum >= pages - 1 ? ' disabled' : ''
  return '<div class="pagination">'
    + '<button onclick="' + prevExpr + '"' + prevDisabled + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (pageNum + 1) + ' of ' + pages + '</span>'
    + '<button onclick="' + nextExpr + '"' + nextDisabled + '>Next</button>'
    + '</div>'
}
let TRACKER_DATA = null, TRACKER_SESSIONS = null, TRACKER_SESSION_DETAIL = null
let SESSIONS_DATA = null, SESSION_EVENTS = null
let pollHandle = null
let LAST_DIAGRAM_FP = ''

function trackerQuery() { return '?period=' + encodeURIComponent(STATE.period) + '&provider=' + encodeURIComponent(STATE.provider) }

function setHash() {
  if (EXTRA_VIEWS[STATE.view]) { location.hash = EXTRA_VIEWS[STATE.view].hash(); return }
  if (STATE.view === 'tracker') {
    let path = '#/tracker'
    if (STATE.trackerSubPage === 'sessions') path = '#/tracker/sessions'
    else if (STATE.trackerSubPage === 'list') path = '#/tracker/list/' + encodeURIComponent(STATE.trackerList || '')
    else if (STATE.trackerSubPage === 'session' && STATE.selectedTrackerSession) {
      path = '#/tracker/session/' + encodeURIComponent(STATE.selectedTrackerSession)
    }
    location.hash = path + trackerQuery()
    return
  }
  // timeline
  const sess = STATE.selectedSession ? '/' + encodeURIComponent(STATE.selectedSession) : ''
  const params = STATE.selectedSession ? '?mode=' + STATE.timelineMode : ''
  location.hash = '#/timeline' + sess + params
}
function readHash() {
  const hash = location.hash || '#/tracker'
  const noHash = hash.replace(/^#/, '')
  const [pathPart, queryPart] = noHash.split('?')
  const segments = pathPart.split('/').filter(Boolean)
  if (EXTRA_VIEWS[segments[0]]) {
    STATE.view = segments[0]
    EXTRA_VIEWS[segments[0]].readHash(segments.slice(1), new URLSearchParams(queryPart || ''))
    return
  }
  STATE.view = segments[0] === 'timeline' ? 'timeline' : 'tracker'
  if (STATE.view === 'tracker') {
    if (segments[1] === 'sessions') {
      STATE.trackerSubPage = 'sessions'
      STATE.selectedTrackerSession = null
    } else if (segments[1] === 'list' && segments[2]) {
      STATE.trackerSubPage = 'list'
      STATE.trackerList = decodeURIComponent(segments[2])
      STATE.selectedTrackerSession = null
    } else if (segments[1] === 'session' && segments[2]) {
      STATE.trackerSubPage = 'session'
      STATE.selectedTrackerSession = decodeURIComponent(segments[2])
    } else {
      STATE.trackerSubPage = 'dashboard'
      STATE.selectedTrackerSession = null
    }
    STATE.selectedSession = null
  } else {
    STATE.selectedSession = segments[1] ? decodeURIComponent(segments[1]) : null
  }
  if (queryPart) {
    const params = new URLSearchParams(queryPart)
    if (params.get('period')) STATE.period = params.get('period')
    if (params.get('provider')) STATE.provider = params.get('provider')
    if (params.get('mode')) STATE.timelineMode = params.get('mode')
  }
}

function gotoTrackerSession(id) {
  STATE.view = 'tracker'
  STATE.trackerSubPage = 'session'
  STATE.selectedTrackerSession = id
  // Reset every per-table page index so the new session opens at page 1
  // for each detail breakdown (otherwise a deep link from one row would
  // land on whatever page the previous session was paged to).
  STATE.trackerModelsPage = 0
  STATE.trackerToolsPage = 0
  STATE.trackerMcpPage = 0
  STATE.trackerBashPage = 0
  STATE.trackerCatsPage = 0
  setHash(); loadAndRender()
}
function gotoTrackerSessions() {
  STATE.view = 'tracker'
  STATE.trackerSubPage = 'sessions'
  STATE.selectedTrackerSession = null
  setHash(); loadAndRender()
}
function gotoTrackerDashboard() {
  STATE.view = 'tracker'
  STATE.trackerSubPage = 'dashboard'
  STATE.selectedTrackerSession = null
  setHash(); loadAndRender()
}

function bar(value, max, width = 80) {
  const w = max > 0 ? Math.round((value / max) * width) : 0
  return '<span class="bar" style="width:' + w + 'px"></span>'
}
` + UI_JS + TRACKER_JS + TRACKER_CHART_JS + SHELL_JS + LOAD_JS + FILTERS_JS + WORKLOG_JS + WORKLOG_DAY_JS + WORKLOG_WEEK_JS + WORKLOG_INSIGHTS_JS + CRAFTFLOW_JS + WORKFLOWS_JS + SEARCH_JS + COMPARE_JS + ALERTS_JS + SETTINGS_JS + TIMELINE_JS + TIMELINE_DIAGRAM_JS + TIMELINE_SEARCH_JS + TIMELINE_COST_JS + TIMELINE_ANOMALIES_JS + TIMELINE_MERGE_JS + TIMELINE_ROI_JS + TIMELINE_REPLAY_JS + TIMELINE_DIFF_JS + TIMELINE_DIFF_JS_RENDER + TIMELINE_SUMMARY_JS + TIMELINE_CULL_JS + TIMELINE_CONTROLS_JS + TIMELINE_STEPS_JS + TIMELINE_DEBUG_JS + String.raw`
// renderTracker / renderTrackerSessionsIndex / renderTrackerSessionDetail
// / renderDaily are emitted from web-js-tracker.ts above.



function wireRowLinks(target) {
  document.querySelectorAll('.row-link').forEach(row => row.addEventListener('click', () => {
    const id = row.dataset.session
    if (!id) return
    if (target === 'tracker') gotoTrackerSession(id)
    else if (target === 'timeline') {
      STATE.view = 'timeline'
      STATE.selectedSession = id
      STATE.timelineMode = 'diagram'
      setHash(); loadAndRender()
    }
  }))
}

function render() {
  renderLoadingOverlay()
  renderProgressBar()
  applyContentModeClass()
  syncFilterControls()
  document.querySelectorAll('aside .nav-item').forEach(el => {
    // The Craftflow page opens from the Workflows tab, so that tab stays lit there.
    el.classList.toggle('active', el.dataset.view === STATE.view || (el.dataset.view === 'workflows' && STATE.view === 'craftflow'))
  })
  const titleEl = document.getElementById('topbar-title')
  const metaEl = document.getElementById('topbar-meta')
  const main = document.getElementById('content')
  const extra = document.getElementById('topbar-extra')
  if (EXTRA_VIEWS[STATE.view]) {
    EXTRA_VIEWS[STATE.view].render(main, titleEl, metaEl, extra)
    return
  }
  if (renderLoadErrorInto(main, titleEl, metaEl, extra)) return
  if (STATE.view === 'tracker') {
    if (STATE.trackerSubPage === 'sessions') {
      titleEl.textContent = 'Sessions'
      metaEl.textContent = TRACKER_SESSIONS ? TRACKER_SESSIONS.length + ' total' : 'loading…'
      extra.innerHTML = ''
      main.innerHTML = renderTrackerSessionsIndex()
      wireRowLinks('tracker')
      const filt = document.getElementById('tracker-sessions-filter')
      if (filt) filt.addEventListener('input', () => {
        document.getElementById('content').innerHTML = renderTrackerSessionsIndex()
        wireRowLinks('tracker')
        const f2 = document.getElementById('tracker-sessions-filter')
        if (f2) { f2.value = filt.value; f2.focus(); f2.setSelectionRange(filt.value.length, filt.value.length); f2.addEventListener('input', filt.oninput) }
      })
      return
    }
    if (STATE.trackerSubPage === 'list') {
      titleEl.textContent = 'Token Tracker'
      metaEl.textContent = TRACKER_DATA ? (TRACKER_DATA.period || '') + '  \u00b7  ' + (TRACKER_DATA.provider || '') : 'loading\u2026'
      extra.innerHTML = ''
      main.innerHTML = renderTrackerList()
      return
    }
    if (STATE.trackerSubPage === 'session') {
      titleEl.textContent = 'Session'
      metaEl.textContent = TRACKER_SESSION_DETAIL
        ? fmtCost(TRACKER_SESSION_DETAIL.cost) + '  ·  ' + TRACKER_SESSION_DETAIL.apiCalls + ' calls'
        : 'loading…'
      extra.innerHTML = ''
      main.innerHTML = renderTrackerSessionDetail()
      return
    }
    titleEl.textContent = 'Token Tracker'
    metaEl.textContent = TRACKER_DATA ? (TRACKER_DATA.period || '') + '  ·  ' + (TRACKER_DATA.provider || '') : 'loading…'
    extra.innerHTML = ''
    main.innerHTML = renderTracker()
    wireRowLinks('tracker')
    return
  }
  // timeline view (period/provider filter the session list: web-js-filters.ts)
  if (!STATE.selectedSession) {
    titleEl.textContent = 'Sessions'
    metaEl.textContent = SESSIONS_DATA ? SESSIONS_DATA.length + ' captured' : 'loading…'
    extra.innerHTML = ''
    main.innerHTML = renderSessionsList()
    document.querySelectorAll('.btn-open').forEach(b => b.addEventListener('click', () => {
      STATE.selectedSession = b.dataset.session
      STATE.timelineMode = 'diagram'
      setHash(); loadAndRender()
    }))
    const filt = document.getElementById('sessions-filter')
    if (filt) filt.addEventListener('input', () => { document.getElementById('content').innerHTML = renderSessionsList() })
    return
  }
  // single-session detail
  titleEl.textContent = 'Session'
  const sess = (SESSIONS_DATA || []).find(s => s.sessionId === STATE.selectedSession)
  metaEl.textContent = sess ? (sess.isLive ? 'live' : (sess.hasStop ? 'stopped' : 'idle')) : ''
  extra.innerHTML =
    '<div class="toggle-group">'
    + '<button data-mode="diagram"' + (STATE.timelineMode === 'diagram' ? ' class="active"' : '') + '>Diagram</button>'
    + '<button data-mode="list"'    + (STATE.timelineMode === 'list'    ? ' class="active"' : '') + '>List</button>'
    + '<button data-mode="debug"'   + (STATE.timelineMode === 'debug'   ? ' class="active"' : '') + '>Debug</button>'
    + '</div>'
  // Skip the diagram-body rewrite when polling re-fetched the same events.
  // Rebuilding innerHTML wipes the SVG and forces a re-layout — that's what
  // teleported the user back to the top mid-interaction. Compare a
  // (session-id, count, last-ts, mode) fingerprint and short-circuit when
  // unchanged.
  const events = SESSION_EVENTS || []
  const fp = STATE.selectedSession + ':' + STATE.timelineMode + ':' + events.length + ':' + (events.length ? events[events.length - 1].ts : '')
    + (STATE.timelineMode === 'debug' ? ':' + debugFingerprint() : '')
  const alreadyMounted = !!document.getElementById('diagram-canvas') || !!main.querySelector('.timeline-list') || !!main.querySelector('.debug-view')
  if (LAST_DIAGRAM_FP === fp && alreadyMounted) {
    document.querySelectorAll('#topbar-extra button').forEach(b => b.addEventListener('click', () => switchTimelineMode(b.dataset.mode)))
    return
  }
  LAST_DIAGRAM_FP = fp
  main.innerHTML = renderSessionDetail()
  wireLoadControls(main)
  document.querySelectorAll('#topbar-extra button').forEach(b => b.addEventListener('click', () => switchTimelineMode(b.dataset.mode)))
  if (STATE.timelineMode === 'diagram' && typeof wireDiagramControls === 'function') {
    wireDiagramControls()
  }
}

function switchTimelineMode(mode) {
  STATE.timelineMode = mode; setHash()
  if (mode === 'debug' && !(DEBUG_DATA && DEBUG_DATA.session === STATE.selectedSession)) loadAndRender()
  else render()
}

function applyContentModeClass() {
  const content = document.getElementById('content')
  if (!content) return
  const isDiagram = STATE.view === 'timeline' && STATE.selectedSession && STATE.timelineMode === 'diagram'
  content.classList.toggle('diagram-mode', !!isDiagram)
}

async function loadAndRender(isBackground = false) {
  if (EXTRA_VIEWS[STATE.view]) {
    // A view's load resolves to false when a background poll left everything as it was: no re-render (it would steal focus).
    let changed = true
    if (!isBackground) { STATE.loading = true; STATE.loadingMsg = 'Loading ' + (EXTRA_VIEWS[STATE.view].title || '') + '…'; renderLoadingOverlay() }
    try { changed = await EXTRA_VIEWS[STATE.view].load(isBackground) } catch (err) { console.error(err) }
    finally { if (!isBackground) STATE.loading = false }
    if (!(isBackground && changed === false)) render()
    schedulePoll(); return
  }
  // Every foreground load shows the overlay over the content; background polls refresh silently so the UI stays
  // interactive. The first load (no data yet) also paints at once and follows the parse progress.
  const hasData = STATE.view === 'tracker'
    ? (TRACKER_DATA !== null)
    : (SESSIONS_DATA !== null)

  if (!isBackground) {
    STATE.loading = true
    STATE.loadError = null
    STATE.loadingMsg = loadingMessage()
    if (!hasData) { openParseProgressStream(); render() } else renderLoadingOverlay()
  }
  try {
    if (STATE.view === 'tracker') {
      if (STATE.trackerSubPage === 'sessions') {
        await fetchTrackerSessions()
      } else if (STATE.trackerSubPage === 'session' && STATE.selectedTrackerSession) {
        await fetchTrackerSession(STATE.selectedTrackerSession)
      } else {
        await fetchTracker()
      }
    } else if (!STATE.selectedSession) {
      await fetchSessions()
    } else {
      await Promise.all([
        fetchSessionEvents(STATE.selectedSession),
        SESSIONS_DATA ? Promise.resolve() : fetchSessions(),
        STATE.timelineMode === 'debug' ? fetchSessionDebug(STATE.selectedSession) : Promise.resolve(),
      ])
    }
  } catch (err) {
    console.error(err)
    // A failed background poll keeps what is on screen; a failed foreground load says why instead of looking empty.
    if (!isBackground) STATE.loadError = err
  }
  finally {
    if (!isBackground) {
      STATE.loading = false
      if (_parseEs) { _parseEs.close(); _parseEs = null }
      STATE.parsePercent = null
    }
  }
  render()
  schedulePoll()
}

function schedulePoll() {
  if (pollHandle) { clearTimeout(pollHandle); pollHandle = null }
  let delay = 10_000
  if (EXTRA_VIEWS[STATE.view]) delay = EXTRA_VIEWS[STATE.view].pollMs()
  if (STATE.view === 'timeline' && !STATE.selectedSession) delay = 5_000
  if (STATE.view === 'timeline' && STATE.selectedSession) {
    const sess = (SESSIONS_DATA || []).find(s => s.sessionId === STATE.selectedSession)
    delay = sess && sess.isLive ? 3_000 : 15_000
  }
  // Background polls must not show the loading overlay
  pollHandle = setTimeout(() => loadAndRender(true), delay)
}

document.addEventListener('DOMContentLoaded', () => {
  readHash()
  document.querySelectorAll('aside .nav-item').forEach(el => {
    const activate = () => {
      STATE.view = el.dataset.view
      STATE.selectedSession = null
      setHash(); loadAndRender()
    }
    el.addEventListener('click', activate)
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate() }
    })
  })
  document.getElementById('period').addEventListener('change', e => {
    STATE.period = e.target.value
    applyGlobalFilter('period')
    STATE.sessionsPage = 0
    STATE.trackerSessionsPage = 0
    setHash(); loadAndRender()
  })
  document.getElementById('provider').addEventListener('change', e => {
    STATE.provider = e.target.value
    applyGlobalFilter('provider')
    STATE.sessionsPage = 0
    STATE.trackerSessionsPage = 0
    setHash(); loadAndRender()
  })
  document.getElementById('period').value = STATE.period
  document.getElementById('provider').value = STATE.provider
  loadAndRender()
  window.addEventListener('hashchange', () => { readHash(); loadAndRender() })
})
`
