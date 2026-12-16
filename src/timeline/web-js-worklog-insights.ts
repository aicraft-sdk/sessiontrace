// Work log Insights page (browser JS, SPEC-0028): range buttons, time by project, a 26-week
// heatmap and a per-project detail. Pure (payload, opts) => html. The server computes every
// number; this only labels and draws them. Every dynamic string goes through escapeHtml and every
// number through Number(). The only arithmetic here is display bucketing (heat level, bar width).
// No backticks or template placeholders in here: this text lives inside a String.raw template.
export const WORKLOG_INSIGHTS_JS = String.raw`
const WL_RANGE_LABELS = { '7': '7 days', '30': '30 days', 'month': 'This month', '90': '90 days', 'all': 'All' }
const WL_DAILY_SHOWN = 90

function renderInsightsRanges(ins) {
  return '<span class="toggle-group" role="group" aria-label="Range">' + WL_RANGES.map(r => {
    const on = ins.range === r
    return '<button id="wl-range-' + r + '"' + (on ? ' class="active"' : '') + ' aria-pressed="' + (on ? 'true' : 'false')
      + '" onclick="worklogRange(\'' + r + '\')">' + WL_RANGE_LABELS[r] + '</button>'
  }).join('') + '</span>'
}

// 26 columns of 7 consecutive days, oldest first; the level (0-4) is relative to the busiest day. The grid is one
// labelled image (its summary says what it shows) with non-interactive cells: a plain tooltip per day, no row or
// gridcell roles that would promise keyboard navigation it does not have.
function renderHeatmap(ins) {
  const cells = Array.isArray(ins.heatmap) ? ins.heatmap : []
  let max = 0
  let maxDate = ''
  let activeDays = 0
  cells.forEach(c => {
    const v = Number(c.wallActiveMs) || 0
    if (v > 0) activeDays++
    if (v > max) { max = v; maxDate = String(c.date) }
  })
  const cols = []
  for (let c = 0; c * 7 < cells.length; c++) {
    cols.push('<div class="wl-hm-col">' + cells.slice(c * 7, c * 7 + 7).map(cell => {
      const v = Number(cell.wallActiveMs) || 0
      const level = v <= 0 || max <= 0 ? 0 : Math.min(4, Math.max(1, Math.ceil((4 * v) / max)))
      return '<div class="wl-hm" data-level="' + level + '" title="' + escapeHtml(String(cell.date) + ': ' + fmtActive(v)) + '"></div>'
    }).join('') + '</div>')
  }
  const summary = 'Wall-clock active time per day, last 26 weeks: ' + wlPlural(activeDays, 'active day') + (max > 0 ? ', busiest ' + maxDate + ' (' + fmtActive(max) + ')' : '')
  return '<div class="wl-heatmap" role="img" aria-label="' + escapeHtml(summary) + '">' + cols.join('') + '</div>'
    + '<div class="wl-hm-legend">' + escapeHtml('Each column is 7 consecutive days, the newest at the right. Darker means more wall-clock active time (busiest day: ' + fmtActive(max) + ').') + '</div>'
}

function renderInsightsProjects(ins, opts) {
  if (!ins.byProject.length) return '<div class="wl-empty"><p>No agent activity in this range</p>' + renderMissingSources(ins) + renderWorklogNotes(ins, false) + renderUnattributedToggle(ins, opts || {}) + '</div>'
  const labels = wlShareLabels(ins.byProject.map(p => p.share))
  return '<ul class="wl-split">' + ins.byProject.map((p, i) => {
    const pct = Math.max(0, Math.min(100, (Number(p.share) || 0) * 100))
    return '<li class="wl-prow">' + wlSwatch(p.project.key)
      + '<button class="wl-pname" data-focus="' + escapeHtml('project:' + p.project.key) + '" title="' + escapeHtml(p.project.path || p.project.name) + '" onclick="worklogProjectAt(' + i + ')">' + escapeHtml(p.project.name) + '</button>'
      + '<div class="wl-pbar"><div class="wl-pfill" style="--wl-hue:' + wlHue(p.project.key) + ';width:' + pct.toFixed(1) + '%"></div></div>'
      + '<span class="wl-lane-total">' + fmtActive(p.activeMs) + '</span><span class="wl-share">' + labels[i] + '</span>'
      + '<span class="wl-dim">' + wlPlural(p.activeDays, 'day') + '</span>'
      + wlHideButton(p.project, i) + '</li>'
  }).join('') + '</ul>'
}

// Daily rhythm of one project: the last WL_DAILY_SHOWN days of the range, bar height relative to its busiest day.
function renderProjectDaily(detail) {
  const days = detail.daily.slice(-WL_DAILY_SHOWN)
  let max = 0
  days.forEach(d => { max = Math.max(max, Number(d.activeMs) || 0) })
  return '<div class="wl-daily" role="list">' + days.map(d => {
    const v = Number(d.activeMs) || 0
    const h = max > 0 ? Math.max(v > 0 ? 4 : 0, Math.round((v / max) * 100)) : 0
    const label = escapeHtml(String(d.date) + ': ' + fmtActive(v))
    return '<div class="wl-dbar" role="listitem" aria-label="' + label + '" title="' + label + '" style="height:' + h + '%"></div>'
  }).join('') + '</div>'
    + (detail.daily.length > WL_DAILY_SHOWN ? '<div class="wl-hm-legend">' + escapeHtml('Showing the last ' + WL_DAILY_SHOWN + ' days of the range.') + '</div>' : '')
}

function renderProjectDetail(ins, d) {
  return '<div class="wl-detail"><button class="wl-back" data-focus="all-projects" onclick="worklogProjectClear()">\u2039 All projects</button>'
    + '<h3 class="wl-h">' + wlSwatch(d.project.key) + escapeHtml(d.project.name) + '</h3>'
    + '<div class="wl-summary-line">' + escapeHtml(fmtActive(d.activeMs) + ' agent time \u00b7 ' + wlPlural(d.activeDays, 'active day')) + '</div>'
    + renderProjectDaily(d)
    + '<h3 class="wl-h">Latest tasks</h3>' + (d.tasks.length ? wlTaskItems(d.tasks) : '<p class="wl-note">No tasks in this range</p>') + '</div>'
}

// A requested project that has no detail: why (hidden, active only outside the range, or no activity), by display name only.
function renderMissingProject(ins) {
  const m = ins.missingProject || {}
  const name = m.name ? String(m.name) : 'This project'
  let msg = name + ' had no activity in this range'
  if (m.state === 'hidden') msg = name + ' is a hidden project'
  else if (m.state === 'outside-range') msg = name + ' had no activity in this range, it was active earlier'
  else if (ins.capped && ins.cappedFromDay) msg += ' (history before ' + String(ins.cappedFromDay) + ' is not searched)'
  const unhide = m.state === 'hidden' ? '<button class="wl-unhide" data-focus="unhide" onclick="worklogUnhideProject()">Unhide</button> ' : ''
  return '<div class="wl-empty"><p>' + escapeHtml(msg) + '</p>' + unhide + '<button class="wl-back" data-focus="all-projects" onclick="worklogProjectClear()">\u2039 All projects</button></div>'
}

// range=all never looks further back than the server's lookback cap: say so when the history reaches it.
function renderCapNote(ins) {
  if (ins.range !== 'all' || ins.capped !== true) return ''
  return '<div class="wl-note">' + escapeHtml('showing the most recent 1830 days' + (ins.cappedFromDay ? ' (since ' + String(ins.cappedFromDay) + ')' : '') + '; older activity is not included') + '</div>'
}

function renderWorklogInsights(ins, opts) {
  const requested = opts && opts.project
  const head = renderInsightsRanges(ins) + renderWorklogIndexing(ins) + renderCapNote(ins)
  let body
  if (requested && ins.project) {
    body = renderProjectDetail(ins, ins.project)
  } else if (requested) {
    body = renderMissingProject(ins)
  } else {
    body = '<div class="wl-summary-line">' + escapeHtml(wlTotals(ins.wallActiveMs, ins.totalActiveMs) + ' \u00b7 ' + wlPlural(ins.byProject.length, 'project') + ' \u00b7 ' + String(ins.from) + ' \u2013 ' + String(ins.to)) + '</div>'
      + renderWorklogNotes(ins, true) + renderUnattributedToggle(ins, opts || {})
      + '<h3 class="wl-h">Time by project</h3>' + renderInsightsProjects(ins, opts)
  }
  return head + body + '<h3 class="wl-h">Last 26 weeks</h3>' + renderHeatmap(ins) + renderHiddenBar(ins)
}
`
