// The topbar PERIOD / PROVIDER filters on every tab (browser JS). Before this they only drove the Token Tracker and
// were disabled elsewhere. Each tab maps them onto what it has:
// - Timeline session list: client-side, by last activity (period) and the 'cursor-' session id prefix (provider).
// - Work Log: provider -> source= on the day/week/insights requests; period -> Today or an Insights range, and its
//   own Today/Insights buttons set the period back where one matches.
// - Craftflow: provider -> its host filter (and back); period -> since= on the metrics request.
// - Settings and a single session's diagram: filters off (they have nothing to filter).
// Periods start at local midnight, as the tracker's getDateRange does (src/commands/_shared.ts); 'all' has no start.
// The tab modules call these hooks guarded by typeof, so each still runs on its own (as their specs load them).
// No backticks or template placeholders in here: this text lives inside a String.raw template.
export const FILTERS_JS = String.raw`
const DAY_MS = 86400000
const PERIOD_LABELS = { today: 'today', week: '7 days', '30days': '30 days', month: 'this month', all: 'all time' }
const PERIOD_TO_WL_RANGE = { week: '7', '30days': '30', month: 'month', all: 'all' }

function periodStartMs(period, now) {
  const d = new Date(now == null ? Date.now() : now)
  const midnight = (back) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime()
  if (period === 'today') return midnight(0)
  if (period === 'week') return midnight(7)
  if (period === '30days') return midnight(30)
  if (period === 'month') return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
  return null
}

function sessionProvider(sessionId) {
  return String(sessionId || '').indexOf('cursor-') === 0 ? 'cursor' : 'claude'
}

// Timeline sessions inside the current period and provider.
function scopeSessions(sessions, now) {
  const start = periodStartMs(STATE.period, now)
  return (sessions || []).filter(s => {
    if (STATE.provider !== 'all' && sessionProvider(s.sessionId) !== STATE.provider) return false
    if (start === null) return true
    const last = Date.parse(s.lastTs || s.firstTs || '')
    return Number.isFinite(last) && last >= start
  })
}

function scopeLabel() {
  return (PERIOD_LABELS[STATE.period] || STATE.period) + (STATE.provider === 'all' ? '' : ' · ' + STATE.provider)
}

// Enables or disables the two selects for the tab being shown; a disabled one says why on hover.
function syncFilterControls() {
  let why = ''
  if (STATE.view === 'settings') why = 'Settings has nothing to filter'
  else if (STATE.view === 'alerts' || STATE.view === 'compare') why = 'This page has nothing to filter'
  else if (STATE.view === 'timeline' && STATE.selectedSession) why = 'Filters apply to the session list; this is one session'
  for (const id of ['period', 'provider']) {
    const el = document.getElementById(id)
    if (!el) continue
    el.disabled = !!why
    el.title = why
    if (el.value !== STATE[id]) el.value = STATE[id]
  }
}

// Craftflow's host names for the provider filter, and back.
function cfHostForProvider(p) { return p === 'claude' ? 'claude-code' : (p === 'cursor' ? 'cursor' : 'all') }
function providerForCfHost(h) { return h === 'claude-code' ? 'claude' : (h === 'cursor' ? 'cursor' : 'all') }
function cfSinceParam() {
  const start = periodStartMs(STATE.period)
  return start === null ? '' : '&since=' + encodeURIComponent(new Date(start).toISOString())
}
function wlSourceParam() { return STATE.provider === 'all' ? '' : '&source=' + encodeURIComponent(STATE.provider) }

// A topbar change reaches every tab's own state, so the next tab opened already follows it.
function applyGlobalFilter(which) {
  if (which === 'provider' && typeof CF !== 'undefined') CF.host = cfHostForProvider(STATE.provider)
  if (which === 'period' && typeof WL !== 'undefined') {
    if (STATE.period === 'today') { WL.page = 'today' }
    else if (PERIOD_TO_WL_RANGE[STATE.period]) { WL.range = PERIOD_TO_WL_RANGE[STATE.period]; WL.page = 'insights'; WL.project = null }
  }
}

// Work Log's own buttons and Craftflow's host select set the topbar back where a value matches.
function syncPeriodFromWorklog() {
  let p = null
  if (WL.page === 'today') p = 'today'
  else if (WL.page === 'insights') { for (const k in PERIOD_TO_WL_RANGE) if (PERIOD_TO_WL_RANGE[k] === WL.range) p = k }
  if (p) STATE.period = p
}
function syncProviderFromCraftflow() { STATE.provider = providerForCfHost(CF.host) }
`
