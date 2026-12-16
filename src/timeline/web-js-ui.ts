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
.ui-bars { display: grid; gap: 2px; }
.ui-bar-row { display: grid; grid-template-columns: minmax(80px, 40%) 1fr auto; gap: 10px; align-items: center; padding: 3px 0; }
.ui-bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ui-bar-track { height: 8px; background: var(--bg-3); border-radius: 4px; min-width: 24px; }
.ui-bar-fill { height: 100%; background: var(--accent); border-radius: 4px; }
.ui-bar-value { text-align: right; color: var(--dim); font-variant-numeric: tabular-nums; min-width: 40px; }
`
