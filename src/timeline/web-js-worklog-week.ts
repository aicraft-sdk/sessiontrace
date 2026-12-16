// Work log Week page (browser JS, SPEC-0028): seven day rows with the sessions on a
// shared per-day track, the per-project split and "What shipped". Pure
// (payload) => html. The server computes every duration; this only places and labels
// them. Every dynamic string goes through escapeHtml and every number through Number().
// No backticks or template placeholders in here: this text lives inside a String.raw template.
export const WORKLOG_WEEK_JS = String.raw`
const WL_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

// Stable hue (0-359) per project key, so a project keeps its colour across days, weeks and reloads.
function wlHue(key) {
  let h = 5381
  const s = String(key)
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h % 360
}

function wlPercent(share) {
  const p = Math.round((Number(share) || 0) * 100)
  return Math.max(0, Math.min(100, p))
}

// Whole percents of a list of shares that add up to the (rounded) total of the shares: largest-remainder rounding, so
// rows never sum to 99 or 101 (a plain Math.round per row does for three equal thirds). A tiny non-zero share (under 1%)
// stays 0 here (wlShareLabels shows it as "<1%") and the points go to the others, so the total is kept by taking from the
// largest. Rows with exactly the same share get the same percent whenever the leftover points can go to whole groups of
// them; when they cannot (three equal thirds) the extra points go to the earlier rows, deterministically.
function wlPercents(shares) {
  const raw = shares.map(s => Math.max(0, (Number(s) || 0) * 100))
  const tiny = raw.map(v => v > 0 && v < 1)
  const floors = raw.map((v, i) => tiny[i] ? 0 : Math.floor(v))
  let left = Math.min(100, Math.round(raw.reduce((a, b) => a + b, 0))) - floors.reduce((a, b) => a + b, 0)
  const groups = new Map()
  raw.forEach((v, i) => {
    if (tiny[i] || v === floors[i]) return
    if (!groups.has(v)) groups.set(v, [])
    groups.get(v).push(i)
  })
  const frac = v => v - Math.floor(v)
  const order = Array.from(groups.entries()).sort((a, b) => frac(b[0]) - frac(a[0]) || a[1][0] - b[1][0]).map(e => e[1])
  const skipped = []
  order.forEach(g => {
    if (g.length <= left) { g.forEach(i => { floors[i]++ }); left -= g.length } else skipped.push(g)
  })
  skipped.forEach(g => g.forEach(i => { if (left > 0) { floors[i]++; left-- } }))
  return floors
}

// The label of every row: "NN%", or "<1%" for a tiny non-zero share (HTML-escaped: it goes straight into markup).
function wlShareLabels(shares) {
  const pcts = wlPercents(shares)
  return pcts.map((n, i) => {
    const v = (Number(shares[i]) || 0) * 100
    return v > 0 && v < 1 ? '&lt;1%' : n + '%'
  })
}

function wlSwatch(key) { return '<span class="wl-swatch" style="--wl-hue:' + wlHue(key) + '"></span>' }

// One row per day. The bars sit on the day's own track (a DST day is 23 or 25 h), coloured by project and
// carrying a title with the clock range and the project name; the legend below names the colours.
function renderWeekRows(week, names) {
  return '<div class="wl-weekrows" role="list">' + week.days.map((d, i) => {
    const span = Number(d.dayEnd) - Number(d.dayStart)
    const bars = (d.sessions || []).map(s => {
      const left = span > 0 ? ((Number(s.start) - Number(d.dayStart)) / span) * 100 : 0
      const width = span > 0 ? ((Number(s.end) - Number(s.start)) / span) * 100 : 0
      const name = names.get(s.projectKey) || s.projectKey
      return '<div class="wl-bar wl-wbar" style="--wl-hue:' + wlHue(s.projectKey) + ';left:' + left.toFixed(2) + '%;width:' + width.toFixed(2)
        + '%" title="' + escapeHtml(wlClock(s.start) + '\u2013' + wlClock(s.end) + ' ' + name) + '"></div>'
    }).join('')
    const label = WL_WEEKDAYS[i] + ' ' + String(d.date).slice(8, 10)
    const link = WL_DATE_RE.test(String(d.date))
      ? '<a class="wl-day-link" href="#/worklog/day/' + escapeHtml(d.date) + '">' + escapeHtml(label) + '</a>'
      : escapeHtml(label)
    const rc = d.recap
    const recapLine = rc && rc.status && rc.status !== 'none'
      ? '<div class="wl-recap wl-recap-row">' + wlRecapBody(rc.status, rc.text, Array.isArray(rc.titles) ? rc.titles : [], rc.reason) + '</div>' : ''
    const same = Math.round((Number(d.activeMs) || 0) / 60000) === Math.round((Number(d.wallActiveMs) || 0) / 60000)
    return '<div class="wl-weekrow" role="listitem">'
      + '<div class="wl-weekday">' + link + '</div>'
      + '<div class="wl-track">' + bars + '</div>'
      + '<div class="wl-lane-total">' + fmtActive(d.wallActiveMs)
      + (same ? '' : '<span class="wl-dim"> \u00b7 agent time ' + fmtActive(d.activeMs) + '</span>') + '</div>' + recapLine + '</div>'
  }).join('') + '</div>'
}

function renderWeekLegend(week) {
  return '<div class="wl-legend">' + week.totals.map(t =>
    '<span class="wl-legend-item">' + wlSwatch(t.project.key) + escapeHtml(t.project.name) + '</span>').join('') + '</div>'
}

function renderWeekSplit(week) {
  const labels = wlShareLabels(week.totals.map(t => t.share))
  return '<ul class="wl-split">' + week.totals.map((t, i) =>
    '<li class="wl-prow wl-prow-week">' + wlSwatch(t.project.key) + '<span class="wl-pname-text" title="' + escapeHtml(t.project.path || t.project.name) + '">' + escapeHtml(t.project.name) + '</span>'
    + '<div class="wl-pbar"><div class="wl-pfill" style="--wl-hue:' + wlHue(t.project.key) + ';width:' + wlPercent(t.share) + '%"></div></div>'
    + '<span class="wl-lane-total">' + fmtActive(t.activeMs) + '</span><span class="wl-share">' + labels[i] + '</span>'
    + wlHideButton(t.project, i) + '</li>').join('') + '</ul>'
}

// The week as a timesheet: one CSV row per day and project with its active minutes (that project's sessions that
// day, as drawn above). Pure; worklogCopyTimesheet puts it on the clipboard.
function wlCsvCell(v) {
  const t = String(v === undefined || v === null ? '' : v)
  return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? '"' + t.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"' : t
}
function wlTimesheetCsv(week) {
  const info = new Map()
  ;(week.totals || []).forEach(t => info.set(t.project.key, t.project))
  const rows = [['date', 'project', 'path', 'active_minutes', 'active_hours']]
  ;(week.days || []).forEach(d => {
    const per = new Map()
    ;(d.sessions || []).forEach(x => per.set(x.projectKey, (per.get(x.projectKey) || 0) + Math.max(0, Number(x.end) - Number(x.start))))
    Array.from(per.keys()).sort().forEach(k => {
      const p = info.get(k) || { name: k, path: k }
      const min = Math.round(per.get(k) / 60000)
      if (min > 0) rows.push([d.date, p.name, p.path || '', String(min), (min / 60).toFixed(2)])
    })
  })
  return rows.map(r => r.map(wlCsvCell).join(',')).join('\n') + '\n'
}
function worklogCopyTimesheet() {
  if (!WL.data || wlKindOf(WL.data) !== 'week') return
  const csv = wlTimesheetCsv(WL.data)
  const done = ok => { WL.copied = ok ? 'Timesheet copied as CSV: paste it into a spreadsheet.' : 'Could not copy; select the text below and copy it.'; WL.copiedCsv = ok ? '' : csv; render() }
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(csv).then(() => done(true), () => done(false))
  else done(false)
}

function renderWorklogWeek(week, opts) {
  const head = wlPager(String(week.start) + ' \u2013 ' + String(week.end), 'Previous week', 'Next week', 'worklogStepWeek(-1)', 'worklogStepWeek(1)')
    + renderWorklogIndexing(week)
  if (!week.totals.length) {
    return head + '<div class="wl-empty"><p>No agent activity this week</p>'
      + (week.hiddenCount ? '<p>' + escapeHtml(wlPlural(week.hiddenCount, 'project')) + ' hidden</p>' : '')
      + renderMissingSources(week) + renderWorklogNotes(week, false) + renderUnattributedToggle(week, opts) + '</div>' + renderHiddenBar(week)
  }
  const names = new Map()
  week.totals.forEach(t => names.set(t.project.key, t.project.name))
  const shipped = week.shipped.length ? wlTaskItems(week.shipped) : '<p class="wl-note">Nothing finished this week</p>'
  return head
    + wlSummaryCards(week.wallActiveMs, week.activeMs, week.totals.length, 'Shipped', week.shipped.length)
    + renderWorklogNotes(week, true) + renderUnattributedToggle(week, opts)
    + '<div class="wl-lanes">' + renderWeekRows(week, names) + '</div>'
    + renderWeekLegend(week)
    + '<div class="wl-h-row"><h3 class="wl-h">Time by project</h3><button id="wl-copy-timesheet" class="wl-retry" onclick="worklogCopyTimesheet()">Copy timesheet (CSV)</button></div>'
    + (WL.copied ? '<div class="wl-note" role="status">' + escapeHtml(WL.copied) + '</div>' + (WL.copiedCsv ? '<textarea class="wl-csv" readonly rows="6">' + escapeHtml(WL.copiedCsv) + '</textarea>' : '') : '')
    + renderWeekSplit(week)
    + '<h3 class="wl-h">What shipped</h3>' + shipped
    + renderHiddenBar(week)
}
`
