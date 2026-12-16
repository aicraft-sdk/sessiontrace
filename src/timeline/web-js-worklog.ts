// Work log view (browser JS, SPEC-0028): registers EXTRA_VIEWS.worklog with the
// shell router and owns navigation, loading, polling and the hide list. The
// pages themselves are rendered by web-js-worklog-day/-week/-insights.ts. The
// view owns its load-error state (a failed fetch renders a message, never an
// endless spinner) and de-duplicates an in-flight request for the same URL, because
// a nav click triggers loadAndRender twice (click plus hashchange).
// The loading, polling and focus half lives in web-js-worklog-load.ts and is appended to this script.
// No backticks or template placeholders in here: this text lives inside a String.raw template.
import { WORKLOG_LOAD_JS } from './web-js-worklog-load.js'

export const WORKLOG_JS = String.raw`
const WL_UNATTRIBUTED_KEY = 'tt.worklog.unattributed' // declared before WL: wlStoredFlag() runs while WL is being built
const WL = { page: 'today', date: null, weekStart: null, range: '30', project: null, data: null, error: null, loading: false, inflight: null, stamp: null, dataUrl: null, includeUnattributed: wlStoredFlag(), prefNotSaved: false, statusBad: null, now: () => Date.now(), hiddenMem: null, hiddenNotSaved: false, dropped: 0, focusId: null, seq: 0, updating: false, renderedSig: null }
const WL_PAGES = ['today', 'yesterday', 'day', 'week', 'insights']
const WL_TABS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'Week'], ['insights', 'Insights']]
const WL_RANGES = ['7', '30', 'month', '90', 'all']
const WL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const WL_HIDDEN_KEY = 'tt.worklog.hidden'
const WL_STATUS_RETRY_MS = 30000
const WL_POLL_MS = 5000
const WL_STATUS_URL = '/api/worklog/status.json'
const WL_MAX_HIDDEN = 200
const WL_MAX_KEY_CHARS = 1024
const WL_MAX_ENCODED = 8000
const WL_HIDDEN_PARAM_LEN = 8 // '&hidden='.length

// Hoisted function declaration: WL above needs it before this point in the script.
function wlStoredFlag() {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(WL_UNATTRIBUTED_KEY) === '1' } catch (err) { return false }
}

function wlLocalDate(d) { return d.getFullYear() + '-' + wlPad2(d.getMonth() + 1) + '-' + wlPad2(d.getDate()) }

// Calendar stepping of a YYYY-MM-DD string (navigation only: every duration is computed by the server).
function wlAddDays(date, n) {
  if (!WL_DATE_RE.test(date)) return date
  const p = date.split('-')
  return wlLocalDate(new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + n))
}

// Hidden project keys live in localStorage. Unreadable storage or malformed JSON
// means "nothing hidden": the worst case is showing a project the user hid. When a
// save failed (private mode, full quota) the in-memory list wins until the page is reloaded.
function wlHidden() {
  if (WL.hiddenMem) return WL.hiddenMem
  try {
    if (typeof localStorage === 'undefined') return []
    const arr = JSON.parse(localStorage.getItem(WL_HIDDEN_KEY) || '[]')
    return Array.isArray(arr) ? arr.filter(k => typeof k === 'string' && k) : []
  } catch (err) { return [] }
}

function wlSaveHidden(list) {
  try {
    if (typeof localStorage === 'undefined') throw new Error('no storage')
    localStorage.setItem(WL_HIDDEN_KEY, JSON.stringify(list))
    WL.hiddenMem = null
    WL.hiddenNotSaved = false
  } catch (err) {
    WL.hiddenMem = list
    WL.hiddenNotSaved = true
  }
}

// The keys that may be sent, plus how many saved ones cannot be: a key with a lone
// surrogate makes encodeURIComponent throw, and oversized keys, keys beyond the 200
// newest and the encoded-size cap (same as the server) would turn every request into a
// 400/431. The oldest keys go first; the count feeds a one-line notice in the page.
function wlUsableHidden() {
  let dropped = 0
  const usable = []
  wlHidden().forEach(k => {
    let enc = null
    try { enc = encodeURIComponent(k) } catch (err) { enc = null }
    if (enc === null || k.length > WL_MAX_KEY_CHARS) dropped++
    else usable.push({ key: k, len: WL_HIDDEN_PARAM_LEN + enc.length })
  })
  let keep = usable.slice(-WL_MAX_HIDDEN)
  dropped += usable.length - keep.length
  let total = keep.reduce((n, e) => n + e.len, 0)
  while (keep.length && total > WL_MAX_ENCODED) { total -= keep[0].len; keep = keep.slice(1); dropped++ }
  return { keys: keep.map(e => e.key), dropped: dropped }
}

// Hidden keys are sent as repeated hidden= params (a key may contain a comma).
function wlViewParams() {
  const h = wlUsableHidden()
  WL.dropped = h.dropped
  return h.keys.map(k => '&hidden=' + encodeURIComponent(k)).join('') + (WL.includeUnattributed ? '&includeUnattributed=1' : '') + (typeof wlSourceParam === 'function' ? wlSourceParam() : '')
}

function wlToday() { return wlLocalDate(new Date()) }
function wlPageDate() {
  if (WL.page === 'yesterday') return wlAddDays(wlToday(), -1)
  if (WL.page === 'day' && WL.date) return WL.date
  return wlToday()
}

function wlDayUrl() { return '/api/worklog/day.json?date=' + encodeURIComponent(wlPageDate()) + wlViewParams() }
function wlWeekUrl() { return '/api/worklog/week.json?start=' + encodeURIComponent(WL.weekStart || wlToday()) + wlViewParams() }
function wlInsightsUrl() {
  return '/api/worklog/insights.json?range=' + encodeURIComponent(WL.range) + (WL.project ? '&project=' + encodeURIComponent(WL.project) : '') + wlViewParams()
}
function wlUrl() {
  if (WL.page === 'week') return wlWeekUrl()
  if (WL.page === 'insights') return wlInsightsUrl()
  return wlDayUrl()
}

// Which page a payload belongs to (a stale payload of another page must never reach the wrong renderer).
function wlKindOf(data) {
  if (data && Array.isArray(data.byProject)) return 'insights'
  if (data && Array.isArray(data.days)) return 'week'
  if (data && Array.isArray(data.projects)) return 'day'
  return null
}
function wlPageKind() { return WL.page === 'week' ? 'week' : (WL.page === 'insights' ? 'insights' : 'day') }

function wlTabs() {
  return '<span class="toggle-group">' + WL_TABS.map(t => {
    const on = WL.page === t[0]
    return '<button id="wl-tab-' + t[0] + '"' + (on ? ' class="active"' : '') + ' aria-pressed="' + (on ? 'true' : 'false')
      + '" onclick="worklogGo(\'' + t[0] + '\')">' + t[1] + '</button>'
  }).join('') + '</span>'
}

function wlBody() {
  const updating = WL.updating ? '<div class="wl-updating" role="status">updating\u2026</div>' : ''
  const err = updating + (WL.error
    ? '<div class="wl-error" role="alert">' + escapeHtml(WL.error) + ' <button class="wl-retry" data-focus="retry" onclick="worklogRetry()">Retry</button></div>'
    : '')
  if (WL.data && wlKindOf(WL.data) === wlPageKind()) {
    const opts = { includeUnattributed: WL.includeUnattributed, prefNotSaved: WL.prefNotSaved, project: WL.project }
    if (WL.page === 'week') return err + renderWorklogWeek(WL.data, opts)
    if (WL.page === 'insights') return err + renderWorklogInsights(WL.data, opts)
    return err + renderWorklogDay(WL.data, opts)
  }
  if (WL.error) return err
  return '<div class="spinner">Loading\u2026</div>'
}

function wlMeta() {
  const d = WL.data
  if (!d || wlKindOf(d) !== wlPageKind()) return WL.loading ? 'loading\u2026' : ''
  const tz = String(d.timeZone || '')
  if (wlKindOf(d) === 'week') return String(d.start) + ' \u2013 ' + String(d.end) + ' \u00b7 ' + tz
  if (wlKindOf(d) === 'insights') return String(d.from) + ' \u2013 ' + String(d.to) + ' \u00b7 ' + tz
  return String(d.date) + ' \u00b7 ' + tz
}

function wlRender(main, titleEl, metaEl, extraEl) {
  const keep = wlFocusedId([main, extraEl])
  titleEl.textContent = 'Work Log'
  metaEl.textContent = wlMeta()
  // Work Log is the journal and timesheet (time, tasks, what shipped); what it cost lives in Token Tracker.
  extraEl.innerHTML = wlTabs() + '<a class="wl-cost-link accent" href="#/tracker' + (typeof trackerQuery === 'function' ? trackerQuery() : '') + '" title="Work Log shows time and tasks; costs are in Token Tracker">Costs \u2192</a>'
  main.innerHTML = wlBody()
  WL.renderedSig = wlSig()
  wlRestoreFocus([WL.focusId, keep], !WL.loading && !WL.updating)
}

function wlGo(focusId) {
  WL.error = null
  WL.copied = ''; WL.copiedCsv = ''
  WL.focusId = focusId || null
  wlNavigated()
  setHash(); return loadAndRender()
}

function worklogGo(page) {
  WL.page = page
  if (page === 'week') WL.weekStart = null
  if (page === 'insights') WL.project = null
  if (typeof syncPeriodFromWorklog === 'function') syncPeriodFromWorklog()
  return wlGo('wl-tab-' + page)
}
function worklogStepDay(n) {
  WL.date = wlAddDays((WL.data && wlKindOf(WL.data) === 'day' && WL.data.date) || wlPageDate(), n)
  WL.page = 'day'
  return wlGo(n < 0 ? 'wl-prev' : 'wl-next')
}
function worklogStepWeek(n) {
  WL.weekStart = wlAddDays((WL.data && wlKindOf(WL.data) === 'week' && WL.data.start) || WL.weekStart || wlToday(), 7 * n)
  WL.page = 'week'
  return wlGo(n < 0 ? 'wl-prev' : 'wl-next')
}
function worklogRange(r) {
  if (WL_RANGES.indexOf(r) < 0) return
  WL.range = r
  WL.page = 'insights'
  if (typeof syncPeriodFromWorklog === 'function') syncPeriodFromWorklog()
  return wlGo('wl-range-' + r)
}
function worklogProjectAt(i) {
  const list = WL.data && wlKindOf(WL.data) === 'insights' ? WL.data.byProject : []
  if (!list[i]) return
  // A key with a lone surrogate cannot go into a URL: the detail is simply unavailable for it.
  try { encodeURIComponent(list[i].project.key) } catch (err) { return }
  WL.project = list[i].project.key
  return wlGo(null)
}
function worklogProjectClear() { WL.project = null; return wlGo('wl-range-' + WL.range) }
function worklogRetry() { WL.error = null; loadAndRender() }

// The projects of the page on screen, in the order they are drawn: Hide buttons refer to them by index
// (an index in an attribute cannot carry a hostile key).
function wlPageProjects() {
  const d = WL.data
  const kind = d ? wlKindOf(d) : null
  if (kind === 'insights') return d.byProject.map(p => p.project)
  if (kind === 'week') return d.totals.map(p => p.project)
  if (kind === 'day') return d.projects.map(p => p.project)
  return []
}
function worklogHideAt(i) {
  const p = wlPageProjects()[i]
  if (!p || typeof p.key !== 'string' || !p.key) return
  const list = wlHidden().filter(k => k !== p.key)
  list.push(p.key)
  wlSaveHidden(list)
  return wlGo('unhide') // the Hide button is gone once the project is: focus moves to the unhide control
}
function worklogUnhideAll() {
  wlSaveHidden([])
  return wlGo(null)
}
// Unhides just the project the Insights detail asked for (it was hidden: the page names it as such).
function worklogUnhideProject() {
  const key = WL.project
  if (key) wlSaveHidden(wlHidden().filter(k => k !== key))
  return wlGo(null)
}
// Forgets the saved hidden keys that matched no project of the page on screen (the payload lists the ones that did).
function worklogForgetUnmatched() {
  const matched = WL.data && Array.isArray(WL.data.hiddenKeys) ? WL.data.hiddenKeys : null
  if (matched === null) return
  wlSaveHidden(wlHidden().filter(k => matched.indexOf(k) >= 0))
  return wlGo(null)
}

function worklogToggleUnattributed(on) {
  WL.includeUnattributed = !!on
  // Private mode or a full quota: the choice applies to this page, and the toggle says it is not remembered.
  try {
    if (typeof localStorage === 'undefined') throw new Error('no storage')
    localStorage.setItem(WL_UNATTRIBUTED_KEY, on ? '1' : '0')
    WL.prefNotSaved = false
  } catch (err) { WL.prefNotSaved = true }
  return loadAndRender()
}

EXTRA_VIEWS.worklog = {
  title: 'Work Log',
  readHash(segments, params) {
    WL.page = WL_PAGES.indexOf(segments[0]) >= 0 ? segments[0] : 'today'
    if (WL.page === 'day') {
      if (WL_DATE_RE.test(segments[1] || '')) WL.date = segments[1]
      else WL.page = 'today'
    }
    if (WL.page === 'week') WL.weekStart = WL_DATE_RE.test(segments[1] || '') ? segments[1] : null
    if (WL.page === 'insights') {
      WL.range = WL_RANGES.indexOf(params.get('range')) >= 0 ? params.get('range') : '30'
      WL.project = params.get('project') || null
    }
    wlNavigated()
  },
  hash() {
    if (WL.page === 'day' && WL.date) return '#/worklog/day/' + WL.date
    if (WL.page === 'week') return '#/worklog/week' + (WL.weekStart ? '/' + WL.weekStart : '')
    if (WL.page === 'insights') return '#/worklog/insights?range=' + WL.range + (WL.project ? '&project=' + encodeURIComponent(WL.project) : '')
    return '#/worklog/' + (WL.page === 'yesterday' ? 'yesterday' : 'today')
  },
  load: wlLoad,
  render: wlRender,
  pollMs() { return WL_POLL_MS },
}
` + WORKLOG_LOAD_JS
