// The Token Tracker's cost chart over time (browser JS): stacked bars per day or week, split by model, project or
// provider, with a cumulative-spend line and, for the current month, a month-end projection. Plain inline SVG, no
// chart library. Input is /api/tracker.json's `daily`: [{ date, cost, estimatedCost, calls, byModel, byProject,
// byProvider }], dates in UTC like the rest of the tracker. Concatenated right after TRACKER_JS.
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const TRACKER_CHART_JS = String.raw`
const CHART_COLORS = ['#2bb594', '#5b9ef5', '#f5c84c', '#c97bff', '#ff8c42', '#5be0e0']
const CHART_OTHER = '#6b7585'
const CHART_GROUPS = [['total', 'Total'], ['model', 'Model'], ['project', 'Project'], ['provider', 'Provider']]
const CHART_W = 720
const CHART_H = 170

// Monday (UTC) of the week a yyyy-mm-dd date falls in.
function chartWeekStart(date) {
  const d = new Date(date + 'T00:00:00Z')
  const back = (d.getUTCDay() + 6) % 7
  d.setUTCDate(d.getUTCDate() - back)
  return d.toISOString().slice(0, 10)
}

// Daily rows grouped into buckets of one day or one week. Each bucket: { key, from, to, cost, est, calls, by }, where
// by is the cost split for the chosen grouping ({} for the total view).
function chartBuckets(daily, bucket, group) {
  const field = group === 'model' ? 'byModel' : group === 'project' ? 'byProject' : group === 'provider' ? 'byProvider' : null
  const map = new Map()
  for (const d of daily) {
    const key = bucket === 'week' ? chartWeekStart(d.date) : d.date
    let b = map.get(key)
    if (!b) { b = { key: key, from: d.date, to: d.date, cost: 0, est: 0, calls: 0, by: {} }; map.set(key, b) }
    if (d.date < b.from) b.from = d.date
    if (d.date > b.to) b.to = d.date
    b.cost += d.cost || 0
    b.est += d.estimatedCost || 0
    b.calls += d.calls || 0
    if (field && d[field]) for (const k of Object.keys(d[field])) b.by[k] = (b.by[k] || 0) + d[field][k]
  }
  return [...map.values()].sort((a, b) => (a.key < b.key ? -1 : 1))
}

// The series to stack: the six costliest names over the whole range, everything else folded into "other".
function chartSeries(buckets, group) {
  if (group === 'total') return [{ name: 'Cost', color: CHART_COLORS[0] }]
  const totals = {}
  for (const b of buckets) for (const k of Object.keys(b.by)) totals[k] = (totals[k] || 0) + b.by[k]
  const names = Object.keys(totals).sort((a, b) => totals[b] - totals[a])
  const top = names.slice(0, CHART_COLORS.length).map((n, i) => ({ name: n, color: CHART_COLORS[i] }))
  if (names.length > CHART_COLORS.length) top.push({ name: 'other', color: CHART_OTHER, rest: true })
  return top
}

// Month-end projection: spend so far this UTC month, scaled to the month's length. Only for the month period, and
// only once a day has passed (a projection from one day is noise). Returns null when not applicable.
function chartProjection(daily, period, now) {
  if (period !== 'month' || !daily.length) return null
  const y = now.getUTCFullYear(), m = now.getUTCMonth()
  const prefix = y + '-' + String(m + 1).padStart(2, '0')
  const elapsed = now.getUTCDate()
  if (elapsed < 2) return null
  const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const sofar = daily.filter(d => d.date.slice(0, 7) === prefix).reduce((s, d) => s + (d.cost || 0), 0)
  return { sofar: sofar, projected: (sofar / elapsed) * days, days: days, elapsed: elapsed }
}

function chartToggle(label, items, current, setter) {
  return '<span class="chart-ctl"><span class="chart-ctl-label">' + escapeHtml(label) + '</span><span class="toggle-group">'
    + items.map(i => '<button type="button" class="' + (i[0] === current ? 'active' : '') + '" onclick="' + setter + "('" + i[0] + "')" + '">' + escapeHtml(i[1]) + '</button>').join('')
    + '</span></span>'
}
function chartSet(key, value) { STATE[key] = value; render() }

// A click on a bar opens the sessions list, narrowed to sessions that were active in that day or week.
function chartOpenRange(from, to) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return
  STATE.trackerSessionsRange = { from: from, to: to }
  STATE.trackerSessionsPage = 0
  gotoTrackerSessions()
}

function chartCostText(n, est) {
  return fmtCost(n) + (est > 0 ? ' (\u2248' + fmtCost(est) + ' estimated)' : '')
}

function renderCostChart(daily) {
  if (!daily.length) return '<div class="empty">no daily data</div>'
  const group = STATE.chartGroup || 'total'
  const bucket = STATE.chartBucket || 'day'
  const cumulative = STATE.chartCumulative !== false
  const buckets = chartBuckets(daily, bucket, group)
  const series = chartSeries(buckets, group)
  const seriesNames = series.filter(s => !s.rest).map(s => s.name)
  const max = Math.max(...buckets.map(b => b.cost), 0.0001)
  const total = buckets.reduce((s, b) => s + b.cost, 0)
  const slot = CHART_W / buckets.length
  const bw = Math.max(1, slot * 0.78)
  let bars = '', line = ''
  let run = 0
  const pts = []
  buckets.forEach((b, i) => {
    const x = i * slot + (slot - bw) / 2
    const label = bucket === 'week' ? 'Week of ' + b.key : b.key
    // Segments, bottom to top: [name, cost, color, hatched].
    let segs
    if (group === 'total') {
      segs = [['exact', Math.max(0, b.cost - b.est), series[0].color, false]]
      if (b.est > 0) segs.push(['estimated', Math.min(b.est, b.cost), series[0].color, true])
    } else {
      segs = series.map(s => {
        const v = s.rest
          ? Object.keys(b.by).filter(k => seriesNames.indexOf(k) < 0).reduce((t, k) => t + b.by[k], 0)
          : (b.by[s.name] || 0)
        return [s.name, v, s.color, false]
      })
    }
    let y = CHART_H
    let tip = label + ': ' + chartCostText(b.cost, b.est) + ' / ' + b.calls + ' calls'
    if (group !== 'total') tip += segs.filter(s => s[1] > 0).map(s => '\n  ' + s[0] + ': ' + fmtCost(s[1])).join('')
    let inner = ''
    for (const s of segs) {
      const h = (s[1] / max) * (CHART_H - 4)
      if (h <= 0) continue
      y -= h
      inner += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1)
        + '" fill="' + (s[3] ? 'url(#est-hatch)' : s[2]) + '"' + (s[3] ? ' stroke="' + s[2] + '" stroke-width="1" vector-effect="non-scaling-stroke"' : '') + '/>'
    }
    // A transparent full-height rect makes thin bars easy to hover and click.
    bars += '<g class="chart-bar" onclick="chartOpenRange(\'' + b.from + "','" + b.to + '\')"><title>' + escapeHtml(tip) + '</title>'
      + '<rect x="' + (i * slot).toFixed(1) + '" y="0" width="' + slot.toFixed(1) + '" height="' + CHART_H + '" fill="transparent"/>' + inner + '</g>'
    run += b.cost
    pts.push((i * slot + slot / 2).toFixed(1) + ',' + (CHART_H - 2 - (run / Math.max(total, 0.0001)) * (CHART_H - 8)).toFixed(1))
  })
  if (cumulative && buckets.length > 1) {
    line = '<polyline points="' + pts.join(' ') + '" fill="none" stroke="var(--accent-2)" stroke-width="2" vector-effect="non-scaling-stroke" pointer-events="none"/>'
  }
  const svg = '<svg class="cost-chart" viewBox="0 0 ' + CHART_W + ' ' + CHART_H + '" preserveAspectRatio="none" role="img" aria-label="Cost over time">'
    + '<defs><pattern id="est-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">'
    + '<rect width="5" height="5" fill="transparent"/><rect width="2" height="5" fill="' + series[0].color + '" opacity="0.7"/></pattern></defs>'
    + '<line x1="0" y1="' + CHART_H + '" x2="' + CHART_W + '" y2="' + CHART_H + '" stroke="var(--border)"/>'
    + bars + line + '</svg>'
  const legend = group === 'total'
    ? '<span><i class="chart-swatch" style="background:' + series[0].color + '"></i>cost</span>'
      + (buckets.some(b => b.est > 0) ? '<span class="est" title="' + escapeHtml(ESTIMATE_WHY) + '"><i class="chart-swatch hatch"></i>estimated</span>' : '')
    : series.map(s => '<span><i class="chart-swatch" style="background:' + s.color + '"></i>' + escapeHtml(shortChartName(s.name, group)) + '</span>').join('')
  const legendFull = legend + (cumulative && buckets.length > 1 ? '<span><i class="chart-swatch line"></i>cumulative</span>' : '')
  const proj = chartProjection(daily, STATE.period, new Date())
  const projText = proj
    ? '<span title="Spend so far this month (' + proj.elapsed + ' of ' + proj.days + ' days) scaled to the whole month">Month-end projection: <b class="gold">'
      + fmtCost(proj.projected) + '</b> (' + fmtCost(proj.sofar) + ' so far)</span>'
    : ''
  const days = new Set(daily.map(d => d.date)).size
  const summary = '<span>' + fmtCost(total) + ' over ' + days + (days === 1 ? ' day' : ' days') + ' \u00b7 avg ' + fmtCost(total / Math.max(days, 1)) + ' / day</span>' + projText
  const note = group !== 'total' && buckets.some(b => b.est > 0)
    ? '<div class="chart-note">Part of this cost is estimated (\u2248); the Total view shows it hatched.</div>' : ''
  return '<div class="chart-controls">'
    + chartToggle('Split', CHART_GROUPS, group, "chartSet.bind(null,'chartGroup')")
    + chartToggle('Bars', [['day', 'Daily'], ['week', 'Weekly']], bucket, "chartSet.bind(null,'chartBucket')")
    + '<label class="chart-ctl"><input type="checkbox"' + (cumulative ? ' checked' : '') + ' onchange="chartSet(\'chartCumulative\', this.checked)"> cumulative</label>'
    + '</div>'
    + svg
    + '<div class="chart-axis"><span>' + escapeHtml(buckets[0].key) + '</span><span>' + escapeHtml(buckets[buckets.length - 1].key) + '</span></div>'
    + '<div class="chart-legend">' + legendFull + '</div>'
    + '<div class="chart-summary">' + summary + '</div>' + note
}

function shortChartName(name, group) { return group === 'project' ? shortProject(name) : name }

// The sessions list's range chip: "active Dec 1 - Dec 7 x". Empty when no range is set.
function chartRangeChip() {
  const r = STATE.trackerSessionsRange
  if (!r) return ''
  const text = r.from === r.to ? r.from : r.from + ' \u2192 ' + r.to
  return '<span class="badge" title="Sessions active in this range (from the cost chart)">active ' + escapeHtml(text)
    + ' <button type="button" class="btn-link" onclick="STATE.trackerSessionsRange = null; render()" aria-label="Clear the date range">\u2715</button></span>'
}
function chartRangeFilter(rows) {
  const r = STATE.trackerSessionsRange
  if (!r) return rows
  return rows.filter(s => (s.firstTs || '').slice(0, 10) <= r.to && (s.lastTs || s.firstTs || '').slice(0, 10) >= r.from)
}
`
