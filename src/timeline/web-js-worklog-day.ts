// Work log day renderers (browser JS, SPEC-0028). Pure (data) => html string
// functions so they can run in a vm context with a stubbed escapeHtml.
// Every dynamic string goes through escapeHtml and every count through Number().
// No backticks or template placeholders in here: this text lives inside a String.raw template.
// The shared pieces (task items, hide controls, notes, partial note) are used by the
// Week and Insights renderers too.
export const WORKLOG_DAY_JS = String.raw`
function wlPad2(n) { return (n < 10 ? '0' : '') + n }
function wlPlural(n, word) { const c = Number(n) || 0; return c + ' ' + word + (c === 1 ? '' : 's') }
function wlClock(ms) { const d = new Date(ms); return wlPad2(d.getHours()) + ':' + wlPad2(d.getMinutes()) }

// "1h 05m" above an hour, "5m" below. Shared by every work-log view.
function fmtActive(ms) {
  const total = Math.round((Number(ms) || 0) / 60000)
  if (total < 60) return total + 'm'
  return Math.floor(total / 60) + 'h ' + wlPad2(total % 60) + 'm'
}

// Both numbers, always labelled: wall-clock active (the union of the minutes across projects) first, then
// agent time (the per-project sum, which counts projects that ran at the same time twice and can pass 24 h).
function wlTotals(wallMs, sumMs) {
  const wall = Number(wallMs)
  return (wallMs !== undefined && wallMs !== null && isFinite(wall) ? fmtActive(wall) + ' wall-clock active \u00b7 ' : '')
    + fmtActive(sumMs) + ' agent time (sum across projects)'
}

// The page's numbers as stat cards (shared widgets): wall-clock active time first, then agent time (the per-project
// sum), the project count and the last card (tasks on a day, shipped tasks on a week). Inside .wl-summary-line.
function wlSummaryCards(wallMs, sumMs, projects, lastLabel, lastCount) {
  const wall = Number(wallMs)
  const cards = []
  if (wallMs !== undefined && wallMs !== null && isFinite(wall)) {
    cards.push(uiStat({ label: 'Active time', value: fmtActive(wall), sub: 'wall-clock, projects together', hint: 'The minutes any agent was working, counted once even when several projects ran at the same time' }))
  }
  cards.push(uiStat({ label: 'Agent time', value: fmtActive(sumMs), sub: 'sum across projects', hint: 'Each project\'s active time added up: projects that ran at the same time count twice' }))
  cards.push(uiStat({ label: 'Projects', value: String(projects) }))
  cards.push(uiStat({ label: lastLabel, value: String(lastCount) }))
  return '<div class="wl-summary-line" aria-label="' + escapeHtml(wlTotals(wallMs, sumMs)) + '">' + uiStatRow(cards) + '</div>'
}

function renderWorklogSummary(day) {
  let tasks = 0
  day.projects.forEach(p => { tasks += p.tasks.length })
  return wlTotals(day.wallActiveMs, day.activeMs) + ' \u00b7 ' + wlPlural(day.projects.length, 'project') + ' \u00b7 ' + wlPlural(tasks, 'task')
}

// Visible window in hours since local midnight: whole hours around the
// sessions, never narrower than 8 h, clamped to the (23/24/25 h) day.
function wlWindow(day) {
  const total = Math.round((day.dayEnd - day.dayStart) / 3600000)
  let lo = Infinity, hi = -Infinity
  day.projects.forEach(p => p.sessions.forEach(s => {
    lo = Math.min(lo, (s.start - day.dayStart) / 3600000)
    hi = Math.max(hi, (s.end - day.dayStart) / 3600000)
  }))
  if (lo === Infinity) { lo = 8; hi = 18 }
  lo = Math.max(0, Math.floor(lo))
  hi = Math.min(total, Math.ceil(hi))
  if (hi - lo < 8) {
    lo = Math.round((lo + hi) / 2 - 4)
    hi = lo + 8
    if (lo < 0) { lo = 0; hi = 8 }
    if (hi > total) { hi = total; lo = Math.max(0, total - 8) }
  }
  return { lo: lo, hi: hi }
}

// A Hide button per project, by index into the projects of the page on screen (see worklogHideAt).
function wlHideButton(project, i) {
  return '<button class="wl-hide" data-focus="' + escapeHtml('hide:' + project.key) + '" aria-label="' + escapeHtml('Hide ' + project.name) + '" onclick="worklogHideAt(' + (Number(i) || 0) + ')">Hide</button>'
}

function renderProjectLanes(day) {
  const w = wlWindow(day)
  const span = w.hi - w.lo
  const pct = h => (((h - w.lo) / span) * 100).toFixed(2)
  const step = span > 12 ? 2 : 1
  let ticks = ''
  for (let h = w.lo; h <= w.hi; h += step) {
    ticks += '<span class="wl-tick" style="left:' + pct(h) + '%">' + wlPad2(new Date(day.dayStart + h * 3600000).getHours()) + '</span>'
  }
  return '<div class="wl-lanes"><div class="wl-axis-row"><div></div><div class="wl-axis">' + ticks + '</div><div></div><div></div></div>' + day.projects.map((p, i) => {
    const bars = p.sessions.map(s => {
      const sh = (s.start - day.dayStart) / 3600000
      const eh = (s.end - day.dayStart) / 3600000
      return '<div class="wl-bar" style="left:' + pct(sh) + '%;width:' + (((eh - sh) / span) * 100).toFixed(2)
        + '%" title="' + wlClock(s.start) + '\u2013' + wlClock(s.end) + '"></div>'
    }).join('')
    return '<div class="wl-lane">'
      + '<div class="wl-lane-label" title="' + escapeHtml(p.project.path) + '">' + escapeHtml(p.project.name) + '</div>'
      + '<div class="wl-track">' + bars + '</div>'
      + '<div class="wl-lane-total">' + fmtActive(p.activeMs) + '</div>'
      + wlHideButton(p.project, i)
      + '</div>'
  }).join('') + '</div>'
}

// The <li> items of a task list (day, week "What shipped" and the Insights project detail).
function wlTaskItems(tasks) {
  return '<ul class="wl-tasks">' + tasks.map(t => {
    const sums = (t.summaries && t.summaries.length ? t.summaries : (t.summary ? [t.summary] : []))
      .map(s => '<div class="wl-summary">' + escapeHtml(s) + '</div>').join('')
    return '<li class="wl-task">'
      + '<span class="wl-status ' + (t.status === 'Doing' ? 'wl-doing' : 'wl-done') + '">' + escapeHtml(t.status) + '</span>'
      + '<span class="wl-title">' + escapeHtml(t.title) + '</span>'
      + '<span class="wl-meta">' + escapeHtml((t.sources || []).join('+')) + ' \u00b7 ' + escapeHtml(t.project.name) + '</span>'
      + sums + '</li>'
  }).join('') + '</ul>'
}

function renderTaskList(day) {
  const tasks = []
  day.projects.forEach(p => p.tasks.forEach(t => tasks.push(t)))
  tasks.sort((a, b) => b.lastTs - a.lastTs)
  return tasks.length ? wlTaskItems(tasks) : ''
}

// Unattributed chats (Cursor chats whose project is unknown) are never lumped into the hidden
// count: they get their own checkbox, which sets the includeUnattributed param.
function renderUnattributedToggle(day, opts) {
  const n = Number(day.unattributedCount)
  if (!(n > 0)) return ''
  const on = !!(opts && opts.includeUnattributed)
  return '<label class="wl-unattributed"><input type="checkbox" data-focus="unattributed" onchange="worklogToggleUnattributed(this.checked)"' + (on ? ' checked' : '') + '> '
    + escapeHtml((on ? 'showing ' : 'show ') + wlPlural(n, 'unattributed chat') + ' (no project found)')
    + (opts && opts.prefNotSaved ? ' <span class="wl-pref-hint">' + escapeHtml('preference not saved') + '</span>' : '') + '</label>'
}

// "Data notes" line: source notes (skipped/malformed/unreadable data), general (cache) notes, excluded
// and hidden counts. Everything is escaped as one string. includeHidden is false
// where the hidden count is already shown (empty state).
function renderWorklogNotes(day, includeHidden) {
  const diag = day.diagnostics || {}
  const src = diag.sources || {}
  const parts = []
  Object.keys(src).forEach(k => (src[k].notes || []).forEach(n => parts.push(k + ': ' + n)))
  ;(Array.isArray(diag.general) ? diag.general : []).forEach(n => parts.push('general: ' + n))
  if (diag.excludedProjects) parts.push(wlPlural(diag.excludedProjects, 'project') + ' excluded')
  if (includeHidden && day.hiddenCount) parts.push(wlPlural(day.hiddenCount, 'project') + ' hidden')
  return parts.length ? '<div class="wl-data-notes">' + escapeHtml('Data notes: ' + parts.join(' \u00b7 ')) + '</div>' : ''
}

// Unhide control. The count is the payload's hiddenCount: projects hidden by key that were active in this view
// (unattributed chats have their own toggle). With none of those but entries saved in this browser the button
// still offers to clear them. Saved keys that match no project of this view (the payload's hiddenKeys names the
// ones that did) are counted next to it, with a forget control: they are kept until the user forgets them.
// Entries that cannot be sent and a failed save are named in one line.
function renderHiddenBar(data) {
  const n = Number(data.hiddenCount) || 0
  const saved = wlHidden()
  const matched = Array.isArray(data.hiddenKeys) ? data.hiddenKeys : null
  const unmatched = matched === null ? 0 : saved.filter(k => matched.indexOf(k) < 0).length
  const parts = []
  if (n > 0) parts.push('<button class="wl-unhide" data-focus="unhide" onclick="worklogUnhideAll()">' + escapeHtml('Hidden (' + n + ') \u00b7 show') + '</button>')
  else if (saved.length > 0) parts.push('<button class="wl-unhide" data-focus="unhide" onclick="worklogUnhideAll()">' + escapeHtml('No hidden project is active here (' + saved.length + ' saved in this browser) \u00b7 show all') + '</button>')
  if (n > 0 && unmatched > 0) parts.push('<span class="wl-pref-hint">' + escapeHtml(wlPlural(unmatched, 'saved hidden key') + (unmatched === 1 ? ' matches' : ' match') + ' nothing in this range') + '</span>')
  if (unmatched > 0) parts.push('<button class="wl-forget" data-focus="forget" title="Remove the saved hidden keys that match nothing in this range" onclick="worklogForgetUnmatched()">forget</button>')
  if (WL.dropped > 0) {
    parts.push('<span class="wl-pref-hint">' + escapeHtml(wlPlural(WL.dropped, 'saved hidden project') + (WL.dropped === 1 ? ' was' : ' were') + ' ignored (invalid or over the request limit)') + '</span>')
  }
  if (WL.hiddenNotSaved) parts.push('<span class="wl-pref-hint">' + escapeHtml('hidden projects are not saved in this browser') + '</span>')
  return parts.length ? '<div class="wl-hidden-bar">' + parts.join(' ') + '</div>' : ''
}

// Slim notes while history is still being read: the background index (partial data) and the inline-budget partial flag.
function renderWorklogIndexing(day) {
  const ix = day.diagnostics && day.diagnostics.indexing
  let out = ''
  if (day.partial === true) out += '<div class="wl-indexing" role="status">still indexing older days; some history may be missing until it finishes</div>'
  if (ix && !ix.done) out += '<div class="wl-indexing" role="status">indexing ' + (Math.round(Number(ix.percent)) || 0) + '%</div>'
  return out
}

// Sources that are not available, named with their reason (empty states).
function renderMissingSources(day) {
  const src = (day.diagnostics && day.diagnostics.sources) || {}
  let missing = ''
  Object.keys(src).forEach(k => {
    if (!src[k].found) missing += '<li>' + escapeHtml(k) + ': ' + escapeHtml(src[k].reason || 'not available') + '</li>'
  })
  return missing ? '<p>Sources not available:</p><ul>' + missing + '</ul>' : ''
}

// < date > stepper shared by the day pages; the week page uses the same shape with week labels.
function wlPager(label, prevLabel, nextLabel, prevCall, nextCall) {
  return '<div class="wl-pager" role="group" aria-label="' + escapeHtml(label) + '">'
    + '<button id="wl-prev" class="wl-step" aria-label="' + prevLabel + '" onclick="' + prevCall + '">\u2039</button>'
    + '<span class="wl-pager-label">' + escapeHtml(label) + '</span>'
    + '<button id="wl-next" class="wl-step" aria-label="' + nextLabel + '" onclick="' + nextCall + '">\u203a</button></div>'
}

function renderWorklogEmpty(day, opts) {
  return '<div class="wl-empty"><p>No agent activity on this day</p>'
    + (day.hiddenCount ? '<p>' + escapeHtml(wlPlural(day.hiddenCount, 'project')) + ' hidden</p>' : '')
    + renderMissingSources(day)
    + renderWorklogNotes(day, false)
    + renderUnattributedToggle(day, opts)
    + '</div>'
}

// Recap line body (Day and Week): the sentence with a quiet "recap" label when there is one, otherwise the day's
// top task titles with "recap pending" / "recap unavailable" (a failed run reads as unavailable; the reason is a tooltip).
function wlRecapBody(status, text, titles, reason) {
  if (text) return '<span class="wl-recap-text">' + escapeHtml(text) + '</span> <span class="wl-recap-tag">' + (status === 'pending' ? 'recap pending' : 'recap') + '</span>'
  const tip = reason ? ' title="' + escapeHtml(reason) + '"' : ''
  return '<span class="wl-recap-titles">' + escapeHtml(titles.join(', ')) + '</span> <span class="wl-recap-tag"' + tip + '>' + (status === 'pending' ? 'recap pending' : 'recap unavailable') + '</span>'
}

// Up to 3 distinct task titles, newest first.
function wlTopTitles(tasks) {
  const out = []
  tasks.slice().sort((a, b) => b.lastTs - a.lastTs).forEach(t => { if (out.length < 3 && out.indexOf(t.title) < 0) out.push(t.title) })
  return out
}

// One recap line under each project of a finished day; today's projects (status none) get none.
function renderDayRecaps(day) {
  const rows = day.projects.filter(p => p.recap && p.recap.status && p.recap.status !== 'none')
  if (!rows.length) return ''
  return '<div class="wl-recaps">' + rows.map(p => '<div class="wl-recap"><span class="wl-recap-name">' + escapeHtml(p.project.name) + '</span> '
    + wlRecapBody(p.recap.status, p.recap.status === 'ready' ? p.recap.text : '', wlTopTitles(p.tasks), p.recap.reason) + '</div>').join('') + '</div>'
}

function renderWorklogDay(day, opts) {
  const head = wlPager(String(day.date), 'Previous day', 'Next day', 'worklogStepDay(-1)', 'worklogStepDay(1)') + renderWorklogIndexing(day)
  if (!day.projects.length) return head + renderWorklogEmpty(day, opts) + renderHiddenBar(day)
  let tasks = 0
  day.projects.forEach(p => { tasks += p.tasks.length })
  return head + wlSummaryCards(day.wallActiveMs, day.activeMs, day.projects.length, 'Tasks', tasks)
    + renderWorklogNotes(day, true) + renderUnattributedToggle(day, opts) + renderProjectLanes(day) + renderDayRecaps(day) + renderTaskList(day) + renderHiddenBar(day)
}
`
