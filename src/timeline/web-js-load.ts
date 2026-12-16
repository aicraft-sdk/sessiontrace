// Data loading for the tracker and timeline views: the fetches, the loading overlay shown while one runs in the
// foreground, and the error card shown when it fails (before this, a failed load only reached the console and the
// page showed its empty state, so a session too big to load read as "No events"). Concatenated into the same
// <script> as web-js.ts, after SHELL_JS; it shares STATE, the *_DATA globals and loadAndRender with it.
export const LOAD_JS = String.raw`
// A failed fetch as an Error that keeps the HTTP status and the server's { error, code } body, when it sent one.
async function httpError(what, r) {
  let body = null
  try { body = await r.json() } catch { body = null }
  const err = new Error(what + ': HTTP ' + r.status)
  err.what = what
  err.status = r.status
  err.code = body && typeof body.code === 'string' ? body.code : ''
  err.serverMessage = body && typeof body.error === 'string' ? body.error : ''
  return err
}

async function fetchTracker() {
  const r = await fetch('/api/tracker.json' + trackerQuery())
  if (!r.ok) throw await httpError('tracker', r)
  TRACKER_DATA = await r.json()
}
async function fetchTrackerSessions() {
  const r = await fetch('/api/tracker-sessions.json' + trackerQuery())
  if (!r.ok) throw await httpError('sessions', r)
  TRACKER_SESSIONS = await r.json()
}
async function fetchTrackerSession(id) {
  const r = await fetch('/api/tracker-session.json' + trackerQuery() + '&id=' + encodeURIComponent(id))
  if (r.status === 404) { TRACKER_SESSION_DETAIL = null; return }
  if (!r.ok) throw await httpError('session', r)
  TRACKER_SESSION_DETAIL = await r.json()
}
async function fetchSessions() {
  const r = await fetch('/api/sessions.json')
  if (!r.ok) throw await httpError('sessions', r)
  SESSIONS_DATA = await r.json()
}

// A session too big for one response can be opened for a recent window instead (?since= with ?session=).
// The window belongs to the session it was chosen for: opening another session starts from the whole session again.
const SESSION_WINDOWS = { '24h': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000 }
function sessionSinceIso() {
  if (!STATE.sessionWindow || STATE.sessionWindowFor !== STATE.selectedSession) return ''
  const ms = SESSION_WINDOWS[STATE.sessionWindow]
  return ms ? new Date(Date.now() - ms).toISOString() : ''
}
function sessionEventsUrl(sessionId, preview) {
  const since = sessionSinceIso()
  return '/api/timeline.json?' + (preview ? 'outputs=preview&' : '') + 'session=' + encodeURIComponent(sessionId)
    + (since ? '&since=' + encodeURIComponent(since) : '')
}
async function fetchSessionEvents(sessionId) {
  const r = await fetch(sessionEventsUrl(sessionId, true)) // full outputs load on demand (showDetails)
  if (!r.ok) throw await httpError('session', r)
  SESSION_EVENTS = await r.json()
}
// The line under the session header while a window is open, with a way back to the whole session.
function sessionWindowNote() {
  if (!sessionSinceIso()) return ''
  const label = STATE.sessionWindow === '24h' ? 'the last 24 hours' : 'the last 7 days'
  return '<div class="load-note">Showing ' + label + ' of this session. '
    + '<button class="btn-link" data-session-window="">Load the whole session</button></div>'
}

// What the overlay says while the current view loads.
function loadingMessage() {
  if (STATE.view === 'tracker') {
    if (STATE.trackerSubPage === 'sessions') return 'Loading sessions…'
    if (STATE.trackerSubPage === 'session') return 'Loading session…'
    return 'Loading tracker…'
  }
  return STATE.selectedSession ? 'Loading session…' : 'Loading sessions…'
}

// The card that replaces the content when a foreground load failed.
function loadErrorHtml(err) {
  const tooLarge = err && err.code === 'timeline_too_large'
  const isSession = STATE.view === 'timeline' && !!STATE.selectedSession
  let title = 'Could not load this page'
  let detail = (err && (err.serverMessage || err.message)) || 'Unknown error'
  let actions = '<button class="btn-open" data-load-retry>Try again</button>'
  if (tooLarge && isSession) {
    title = 'This session is too big to open in one go'
    detail = 'Its events are over the dashboard\'s size limit for one load. Open a recent part of it instead.'
    actions = '<button class="btn-open" data-session-window="24h">Open the last 24 hours</button>'
      + '<button class="btn-open" data-session-window="7d">Open the last 7 days</button>'
  } else if (err && err.status === 503) {
    detail += ' The server is busy or the data is too large; try again in a moment.'
  }
  const back = isSession ? '<a href="#/timeline" class="accent">← all sessions</a>' : ''
  return '<div class="card span-12 load-error" role="alert">'
    + back
    + '<div class="load-error-title">' + escapeHtml(title) + '</div>'
    + '<div class="load-error-detail">' + escapeHtml(detail) + '</div>'
    + '<div class="load-error-actions">' + actions + '</div>'
    + '</div>'
}

// Wires the retry and window buttons of the error card and of the window note (both re-load in the foreground).
function wireLoadControls(root) {
  root.querySelectorAll('[data-load-retry]').forEach((b) => b.addEventListener('click', () => loadAndRender()))
  root.querySelectorAll('[data-session-window]').forEach((b) => b.addEventListener('click', () => {
    STATE.sessionWindow = b.dataset.sessionWindow || null
    STATE.sessionWindowFor = STATE.selectedSession
    LAST_DIAGRAM_FP = ''
    loadAndRender()
  }))
}

// render() calls this first for the tracker and timeline views: true when it drew the error card instead.
function renderLoadErrorInto(main, titleEl, metaEl, extra) {
  if (!STATE.loadError) return false
  titleEl.textContent = STATE.view === 'tracker' ? 'Token Tracker' : (STATE.selectedSession ? 'Session' : 'Sessions')
  metaEl.textContent = 'failed to load'
  extra.innerHTML = ''
  LAST_DIAGRAM_FP = ''
  main.innerHTML = loadErrorHtml(STATE.loadError)
  wireLoadControls(main)
  return true
}
`
