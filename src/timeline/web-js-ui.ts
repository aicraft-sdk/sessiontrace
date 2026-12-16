// Shared dashboard widgets (browser JS). Every tab builds its stat cards, bar lists, tables, panels, pagers and empty
// states with these helpers, so the pieces look and behave the same everywhere. Each helper takes plain data and
// returns an HTML string; it never touches the DOM. Text arguments named label/title/hint/text are escaped here;
// arguments named html (and cell renderers) are trusted HTML that the caller has already escaped.
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const UI_JS = String.raw`
// How many rows a list shows before "See all" (the dashboard keeps every list short).
const UI_LIST_LIMIT = 8

function uiAttr(v) { return escapeHtml(String(v === undefined || v === null ? '' : v)) }

// One number with a label. opts: { label, value (text), valueHtml, sub (text), subHtml, hint, tone: 'gold'|'',
// span: 3|4|6|8|12 inside a .grid, or none inside uiStatRow; showHint: print the hint under the value;
// extraHtml: trusted HTML appended at the end }.
function uiStat(opts) {
  const o = opts || {}
  const cls = 'card ui-stat' + (o.span ? ' span-' + o.span : '')
  const value = o.valueHtml !== undefined ? o.valueHtml : escapeHtml(String(o.value === undefined ? '' : o.value))
  const sub = o.subHtml !== undefined ? o.subHtml : (o.sub ? escapeHtml(o.sub) : '')
  return '<div class="' + cls + '"' + (o.hint ? ' title="' + uiAttr(o.hint) + '"' : '') + '>'
    + '<h3>' + escapeHtml(o.label || '') + '</h3>'
    + '<div class="big' + (o.tone ? ' ' + o.tone : '') + '">' + value + '</div>'
    + (sub ? '<div class="sub">' + sub + '</div>' : '')
    + (o.hint && o.showHint ? '<div class="ui-hint">' + escapeHtml(o.hint) + '</div>' : '')
    + (o.extraHtml || '')
    + '</div>'
}

// A row of stat cards that never leaves one card alone on a line: the column count divides the card count
// (8 cards = 4 x 2, 6 = 3 x 2, 5 or fewer = one row), and narrow windows fall back to two columns.
function uiStatRow(cards) {
  const n = cards.length
  const cols = n <= 5 ? n : (n % 4 === 0 ? 4 : n % 3 === 0 ? 3 : Math.ceil(n / 2))
  return '<div class="ui-stats" style="--ui-cols:' + Math.max(1, cols) + '">' + cards.join('') + '</div>'
}

// A titled box. opts: { title, hint, actionHtml (right of the title), html (body), span, cls }.
function uiPanel(opts) {
  const o = opts || {}
  const cls = 'card ui-panel' + (o.span ? ' span-' + o.span : '') + (o.cls ? ' ' + o.cls : '')
  const head = (o.title || o.actionHtml)
    ? '<div class="ui-panel-head"><h3>' + escapeHtml(o.title || '') + '</h3>' + (o.actionHtml || '') + '</div>'
    : ''
  return '<div class="' + cls + '">' + head + (o.hint ? '<p class="ui-hint">' + escapeHtml(o.hint) + '</p>' : '') + (o.html || '') + '</div>'
}

// Muted text for "nothing here", with optional trusted action HTML (a link or button).
function uiEmpty(text, actionHtml) {
  return '<div class="ui-empty">' + escapeHtml(text || 'No data') + (actionHtml ? ' ' + actionHtml : '') + '</div>'
}

// "See all (N)" link, shown only when there are more rows than the list shows.
function uiSeeAll(total, href, shown) {
  if (!href || !(total > (shown === undefined ? UI_LIST_LIMIT : shown))) return ''
  return '<a class="ui-see-all accent" href="' + uiAttr(href) + '">See all (' + total + ') \u2192</a>'
}

// Horizontal bars, largest first as given. items: [{ label, value (number), display (text), color, html (trusted
// label), title }]. opts: { limit, empty }.
function uiBars(items, opts) {
  const o = opts || {}
  const list = (items || []).slice(0, o.limit === undefined ? items.length : o.limit)
  if (list.length === 0) return uiEmpty(o.empty || 'No data')
  const max = Math.max(...list.map(i => Number(i.value) || 0), 0)
  return '<div class="ui-bars">' + list.map(i => {
    const pct = max > 0 ? Math.max(1, Math.round(((Number(i.value) || 0) / max) * 100)) : 0
    const label = i.html !== undefined ? i.html : escapeHtml(String(i.label === undefined ? '' : i.label))
    const title = i.title !== undefined ? i.title : (i.label === undefined ? '' : String(i.label))
    return '<div class="ui-bar-row"><div class="ui-bar-label" title="' + uiAttr(title) + '">' + label + '</div>'
      + '<div class="ui-bar-track"><div class="ui-bar-fill" style="width:' + pct + '%' + (i.color ? ';background:' + i.color : '') + '"></div></div>'
      + '<div class="ui-bar-value">' + escapeHtml(String(i.display === undefined ? (i.value === undefined ? '' : i.value) : i.display)) + '</div></div>'
  }).join('') + '</div>'
}

// A table. cols: [{ label, align: 'right'|'', cls, render(row, index) -> trusted HTML }]. opts: { limit, empty,
// rowAttrs(row, index) -> trusted attribute string, head: false to drop the header row }.
function uiTable(cols, rows, opts) {
  const o = opts || {}
  const list = (rows || []).slice(0, o.limit === undefined ? (rows || []).length : o.limit)
  const head = o.head === false ? '' : '<thead><tr>' + cols.map(c => '<th' + (c.align === 'right' ? ' class="right"' : '') + '>' + escapeHtml(c.label || '') + '</th>').join('') + '</tr></thead>'
  const body = list.length === 0
    ? '<tr><td class="ui-empty-cell" colspan="' + cols.length + '">' + escapeHtml(o.empty || 'No data') + '</td></tr>'
    : list.map((r, i) => '<tr' + (o.rowAttrs ? ' ' + o.rowAttrs(r, i) : '') + '>' + cols.map(c => {
        const cls = [c.align === 'right' ? 'right' : '', c.cls || ''].filter(Boolean).join(' ')
        return '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + c.render(r, i) + '</td>'
      }).join('') + '</tr>').join('')
  return '<table class="ui-table">' + head + '<tbody>' + body + '</tbody></table>'
}

// Prev / Page N of M / Next. Empty when everything fits on one page. prevCall/nextCall are trusted onclick JS.
function uiPager(page, totalPages, prevCall, nextCall) {
  if (!(totalPages > 1)) return ''
  return '<div class="pagination">'
    + '<button onclick="' + prevCall + '"' + (page <= 0 ? ' disabled' : '') + '>Prev</button>'
    + '<span class="page-indicator">Page ' + (page + 1) + ' of ' + totalPages + '</span>'
    + '<button onclick="' + nextCall + '"' + (page >= totalPages - 1 ? ' disabled' : '') + '>Next</button>'
    + '</div>'
}
// Full-list pages behind "See all". A view builds a list definition from data it already has and renders it with
// uiListPage: every row, a filter box, sortable columns and 25 rows a page. def: { key, title, backHref, backLabel,
// rows, cols: [{ label, align, render, sort(row) -> number|string }], text(row) -> string for the filter }.
// Sort, filter and page live in UI_LIST and reset when another list opens.
const UI_LIST = { key: null, sort: -1, desc: true, page: 0, q: '' }
const UI_LIST_PAGE = 25

function uiListReset(key) {
  if (UI_LIST.key === key) return
  UI_LIST.key = key; UI_LIST.sort = -1; UI_LIST.desc = true; UI_LIST.page = 0; UI_LIST.q = ''
}

function uiListRows(def) {
  const q = UI_LIST.q.trim().toLowerCase()
  let rows = (def.rows || []).slice()
  if (q && def.text) rows = rows.filter(r => String(def.text(r)).toLowerCase().indexOf(q) >= 0)
  const col = def.cols[UI_LIST.sort]
  if (col && col.sort) {
    const dir = UI_LIST.desc ? -1 : 1
    rows.sort((a, b) => {
      const x = col.sort(a), y = col.sort(b)
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir
      return String(x).localeCompare(String(y)) * dir
    })
  }
  return rows
}

function uiListPage(def) {
  if (!def) return uiEmpty('This list is not available.', '<a class="accent" href="' + uiAttr('#/') + '">Back</a>')
  uiListReset(def.key)
  const rows = uiListRows(def)
  const pages = Math.max(1, Math.ceil(rows.length / UI_LIST_PAGE))
  if (UI_LIST.page >= pages) UI_LIST.page = pages - 1
  if (UI_LIST.page < 0) UI_LIST.page = 0
  const cols = def.cols.map((c, i) => {
    if (!c.sort) return c
    const mark = UI_LIST.sort === i ? (UI_LIST.desc ? ' \u2193' : ' \u2191') : ''
    return Object.assign({}, c, { label: c.label + mark, sortIndex: i })
  })
  const head = '<thead><tr>' + cols.map(c => '<th' + (c.align === 'right' ? ' class="right"' : '') + '>'
    + (c.sortIndex !== undefined
      ? '<button class="ui-sort" onclick="uiListSort(' + c.sortIndex + ')">' + escapeHtml(c.label) + '</button>'
      : escapeHtml(c.label || ''))
    + '</th>').join('') + '</tr></thead>'
  const slice = rows.slice(UI_LIST.page * UI_LIST_PAGE, (UI_LIST.page + 1) * UI_LIST_PAGE)
  const table = uiTable(def.cols, slice, { empty: UI_LIST.q ? 'No rows match the filter.' : 'No data', rowAttrs: def.rowAttrs }).replace(/<thead>[\s\S]*?<\/thead>/, head)
  return '<div class="ui-list-head">'
    + '<a class="accent" href="' + uiAttr(def.backHref) + '">\u2190 ' + escapeHtml(def.backLabel || 'Back') + '</a>'
    + '<div class="ui-list-title">' + escapeHtml(def.title) + '</div>'
    + '<div class="ui-list-count">' + (rows.length === (def.rows || []).length ? rows.length : rows.length + ' of ' + (def.rows || []).length) + ' rows</div>'
    + (def.text ? '<input id="ui-list-filter" class="ui-list-filter" placeholder="Filter\u2026" value="' + uiAttr(UI_LIST.q) + '" oninput="uiListFilter(this.value)"/>' : '')
    + '</div>'
    + '<div class="card span-12 ui-list-card">' + table + '</div>'
    + uiPager(UI_LIST.page, pages, 'uiListGo(-1)', 'uiListGo(1)')
}

function uiListSort(i) {
  if (UI_LIST.sort === i) UI_LIST.desc = !UI_LIST.desc
  else { UI_LIST.sort = i; UI_LIST.desc = true }
  UI_LIST.page = 0
  render()
}
function uiListGo(step) { UI_LIST.page += step; render() }
function uiListFilter(q) {
  UI_LIST.q = String(q || ''); UI_LIST.page = 0
  render()
  const el = typeof document !== 'undefined' && document.getElementById ? document.getElementById('ui-list-filter') : null
  if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length) }
}
`

// Styles for the widgets above. Reuses the shared design tokens (--bg-*, --fg, --dim, --accent, --border).
export const UI_CSS = `
.ui-stats { display: grid; gap: 12px; grid-template-columns: repeat(var(--ui-cols, 4), minmax(0, 1fr)); margin: 0 0 16px; }
@media (max-width: 900px) { .ui-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.ui-stats .card { min-width: 0; }
.ui-hint { margin: 0 0 10px; font-size: 11px; color: var(--dim); }
.ui-stat .ui-hint { margin: 6px 0 0; }
.ui-panel-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.ui-panel-head h3 { margin: 0; }
.ui-see-all { font-size: 11px; white-space: nowrap; }
.ui-empty, .ui-empty-cell { color: var(--dim); padding: 12px 4px; }
.ui-empty-cell { text-align: center; }
.ui-table td.nowrap { white-space: nowrap; }
.ui-bars { display: grid; gap: 2px; }
.ui-bar-row { display: grid; grid-template-columns: minmax(80px, 40%) 1fr auto; gap: 10px; align-items: center; padding: 3px 0; }
.ui-bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ui-bar-track { height: 8px; background: var(--bg-3); border-radius: 4px; min-width: 24px; }
.ui-bar-fill { height: 100%; background: var(--accent); border-radius: 4px; }
.ui-bar-value { text-align: right; color: var(--dim); font-variant-numeric: tabular-nums; min-width: 40px; }
.ui-list-head { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 10px; }
.ui-list-title { font-size: 18px; font-weight: 600; }
.ui-list-count { color: var(--dim); font-size: 12px; }
.ui-list-filter { margin-left: auto; min-width: 260px; }
.ui-list-card { padding: 0; overflow: hidden; }
.ui-sort { background: none; border: 0; padding: 0; font: inherit; color: inherit; text-transform: inherit; letter-spacing: inherit; cursor: pointer; }
.ui-sort:hover { color: var(--fg); }
`
