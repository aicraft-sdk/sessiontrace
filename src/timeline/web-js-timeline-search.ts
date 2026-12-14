// Search & filter overlay for the timeline canvas (Phase 04).
//
// Exports:
//   1. TIMELINE_SEARCH_JS — browser string concatenated into the <script>
//      block alongside TIMELINE_DIAGRAM_JS + TIMELINE_CONTROLS_JS. Runs in
//      the same shared scope (GRAPH_DATA, GRAPH_VIEW, applyTransform).
//   2. Pure TypeScript helpers (filterNodes, encodeUrlHash, decodeUrlHash)
//      used in tests without a DOM (the test file imports them directly).
//
// LOC budget: ≤ 350 (AGENTS.md hard cap = 500; plan cap = 350).

// ---------------------------------------------------------------------------
// Pure TypeScript helpers — testable in Node, also inlined in TIMELINE_SEARCH_JS
// ---------------------------------------------------------------------------

/** Minimal shape of a graph node that the filter pipeline needs. */
export type GraphNode = {
  nodeId: string
  hookType: string
  toolName: string | null
  toolInput: string | null
  toolOutput: string | null
  prompt: string | null
  synthetic?: string
  resultStatus: string | null
  [key: string]: unknown
}

export type SearchFilter = {
  query: string
  tools: string[]
  errorsOnly: boolean
  since: string | null
  tag: string | null
}

/** Determine whether a single node matches the given filter. */
function nodeMatchesFilter(n: GraphNode, f: SearchFilter): boolean {
  // Synthetic roots (main-agent, sub-agent, session-start) always pass through
  // so the graph structure stays legible even when tool filters are active.
  const isSynthetic = Boolean(n.synthetic)

  // Tools filter — skip for synthetic roots
  if (!isSynthetic && f.tools.length > 0 && n.toolName) {
    if (!f.tools.includes(n.toolName)) return false
  }

  // Errors filter
  if (f.errorsOnly && !isSynthetic) {
    if (n.resultStatus !== 'error') return false
  }

  // Text query filter — match toolName, toolInput, toolOutput, prompt
  if (f.query) {
    const q = f.query.toLowerCase()
    const name = (n.toolName ?? '').toLowerCase()
    const inp = (n.toolInput ?? '').toLowerCase()
    const out = (n.toolOutput ?? '').toLowerCase()
    const pmt = (n.prompt ?? '').toLowerCase()
    if (!name.includes(q) && !inp.includes(q) && !out.includes(q) && !pmt.includes(q)) {
      // Pass synthetic nodes even on text mismatch so the chain remains visible
      if (!isSynthetic) return false
    }
  }

  return true
}

/**
 * Apply a SearchFilter to an array of graph nodes.
 * Returns `matched` (nodes that pass) and `dimmed` (nodes that fail).
 * Runs in O(n) — no sorting, no re-layout. Safe for 5000 nodes <50ms.
 */
export function filterNodes(
  nodes: GraphNode[],
  filter: SearchFilter,
): { matched: GraphNode[]; dimmed: GraphNode[] } {
  const noFilter =
    !filter.query && filter.tools.length === 0 && !filter.errorsOnly && !filter.since && !filter.tag
  if (noFilter) return { matched: nodes, dimmed: [] }

  const matched: GraphNode[] = []
  const dimmed: GraphNode[] = []
  for (const n of nodes) {
    if (nodeMatchesFilter(n, filter)) matched.push(n)
    else dimmed.push(n)
  }
  return { matched, dimmed }
}

/** Encode a SearchFilter into a URL hash fragment (without the leading `#`). */
export function encodeUrlHash(filter: SearchFilter): string {
  const params: string[] = []
  if (filter.query) params.push('q=' + encodeURIComponent(filter.query))
  if (filter.tools.length > 0) params.push('tools=' + encodeURIComponent(filter.tools.join(',')))
  if (filter.errorsOnly) params.push('err=1')
  if (filter.since) params.push('since=' + encodeURIComponent(filter.since))
  if (filter.tag) params.push('tag=' + encodeURIComponent(filter.tag))
  return params.join('&')
}

/** Parse a URL hash fragment back into a SearchFilter. */
export function decodeUrlHash(hash: string): SearchFilter {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  const toolsStr = params.get('tools') ?? ''
  return {
    query: params.get('q') ?? '',
    tools: toolsStr ? toolsStr.split(',').map((t) => decodeURIComponent(t)) : [],
    errorsOnly: params.get('err') === '1',
    since: params.get('since') ?? null,
    tag: params.get('tag') ?? null,
  }
}

// ---------------------------------------------------------------------------
// Browser string — same logic inlined for the runtime <script> context
// ---------------------------------------------------------------------------

export const TIMELINE_SEARCH_JS = String.raw`
// ---- Phase 04: Search & filter -------------------------------------------
// Module-scope state (shared runtime globals — same script block as
// TIMELINE_DIAGRAM_JS + TIMELINE_CONTROLS_JS).
let SEARCH_QUERY = ''
let SEARCH_FILTER = { tools: [], errorsOnly: false, since: null, tag: null }
let SEARCH_HITS = []
let SEARCH_HIT_IDX = -1

function _searchNodeMatches(n, query, filter) {
  const isSynthetic = Boolean(n.synthetic)
  if (!isSynthetic && filter.tools && filter.tools.length > 0 && n.toolName) {
    if (filter.tools.indexOf(n.toolName) === -1) return false
  }
  if (filter.errorsOnly && !isSynthetic) {
    if (n.resultStatus !== 'error') return false
  }
  if (query) {
    const q = query.toLowerCase()
    const name = (n.toolName || '').toLowerCase()
    const inp  = (n.toolInput || '').toLowerCase()
    const out  = (n.toolOutput || '').toLowerCase()
    const pmt  = (n.prompt || '').toLowerCase()
    if (!name.includes(q) && !inp.includes(q) && !out.includes(q) && !pmt.includes(q)) {
      if (!isSynthetic) return false
    }
  }
  return true
}

function applyFilters() {
  if (!GRAPH_DATA) return
  const noFilter = !SEARCH_QUERY && (!SEARCH_FILTER.tools || SEARCH_FILTER.tools.length === 0)
                   && !SEARCH_FILTER.errorsOnly && !SEARCH_FILTER.since && !SEARCH_FILTER.tag
  SEARCH_HITS = []
  SEARCH_HIT_IDX = -1
  const svg = document.getElementById('diagram-svg')
  if (!svg) return
  const gnodes = svg.querySelectorAll('g.gnode')
  if (noFilter) {
    for (const g of gnodes) { g.classList.remove('dim', 'search-hit') }
    _updateSearchCount(null, GRAPH_DATA.nodes.length)
    return
  }
  const matchIds = new Set()
  for (const n of GRAPH_DATA.nodes) {
    if (_searchNodeMatches(n, SEARCH_QUERY, SEARCH_FILTER)) matchIds.add(n.nodeId)
  }
  SEARCH_HITS = GRAPH_DATA.nodes.filter(n => matchIds.has(n.nodeId))
  for (const g of gnodes) {
    const isMatch = matchIds.has(g.dataset.uuid)
    g.classList.toggle('dim', !isMatch)
    g.classList.toggle('search-hit', isMatch && Boolean(SEARCH_QUERY))
  }
  _updateSearchCount(SEARCH_HITS.length, GRAPH_DATA.nodes.length)
}

function _updateSearchCount(matched, total) {
  const el = document.getElementById('search-count')
  if (!el) return
  if (matched === null) { el.textContent = ''; return }
  if (matched === 0) {
    el.textContent = '0 of ' + total + ' nodes match — clear filters?'
    el.style.color = 'var(--bad)'
  } else {
    el.textContent = matched + ' of ' + total + ' match'
    el.style.color = 'var(--dim)'
  }
}

function navigateHits(dir) {
  if (!SEARCH_HITS.length) return
  SEARCH_HIT_IDX = (SEARCH_HIT_IDX + dir + SEARCH_HITS.length) % SEARCH_HITS.length
  const n = SEARCH_HITS[SEARCH_HIT_IDX]
  if (!n) return
  const svg = document.getElementById('diagram-svg')
  const canvas = document.getElementById('diagram-canvas')
  if (!svg || !canvas) return
  const cw = canvas.clientWidth, ch = canvas.clientHeight
  const NODE_W = 200, NODE_H = 36
  const s = Math.min(2, Math.max(0.5, Math.min(cw / (NODE_W * 3), ch / (NODE_H * 5))))
  GRAPH_VIEW.scale = s
  GRAPH_VIEW.tx = cw / 2 - (n.x + NODE_W / 2) * s
  GRAPH_VIEW.ty = ch / 2 - (n.y + NODE_H / 2) * s
  applyTransform(svg)
}

function updateUrlHash() {
  const parts = []
  if (SEARCH_QUERY) parts.push('q=' + encodeURIComponent(SEARCH_QUERY))
  const tools = SEARCH_FILTER.tools || []
  if (tools.length > 0) parts.push('tools=' + encodeURIComponent(tools.join(',')))
  if (SEARCH_FILTER.errorsOnly) parts.push('err=1')
  if (SEARCH_FILTER.since) parts.push('since=' + encodeURIComponent(SEARCH_FILTER.since))
  if (SEARCH_FILTER.tag) parts.push('tag=' + encodeURIComponent(SEARCH_FILTER.tag))
  const fragment = parts.join('&')
  history.replaceState(null, '', fragment ? '#' + fragment : location.pathname + location.search)
}

function loadFromUrlHash() {
  const hash = location.hash.replace(/^#/, '')
  const params = new URLSearchParams(hash)
  SEARCH_QUERY = params.get('q') || ''
  const toolsStr = params.get('tools') || ''
  SEARCH_FILTER.tools = toolsStr ? toolsStr.split(',') : []
  SEARCH_FILTER.errorsOnly = params.get('err') === '1'
  SEARCH_FILTER.since = params.get('since') || null
  SEARCH_FILTER.tag = params.get('tag') || null
  const inp = document.getElementById('search-input')
  if (inp) inp.value = SEARCH_QUERY
  applyFilters()
}

function resetSearch() {
  SEARCH_QUERY = ''
  SEARCH_FILTER = { tools: [], errorsOnly: false, since: null, tag: null }
  SEARCH_HITS = []
  SEARCH_HIT_IDX = -1
  const overlay = document.getElementById('search-overlay')
  const input = document.getElementById('search-input')
  if (overlay) overlay.classList.remove('open')
  if (input) input.value = ''
  applyFilters()
}

function openSearch() {
  const overlay = document.getElementById('search-overlay')
  if (!overlay) return
  overlay.classList.add('open')
  const inp = document.getElementById('search-input')
  if (inp) { inp.focus(); inp.select() }
}

function closeSearch() {
  const overlay = document.getElementById('search-overlay')
  if (overlay) overlay.classList.remove('open')
  SEARCH_QUERY = ''
  SEARCH_FILTER = { tools: [], errorsOnly: false, since: null, tag: null }
  applyFilters()
  updateUrlHash()
}

function _buildSearchOverlay() {
  const overlay = document.createElement('div')
  overlay.id = 'search-overlay'
  overlay.innerHTML =
    '<div style="display:flex;align-items:center;gap:6px">'
  + '<input id="search-input" type="text" placeholder="search nodes…" autocomplete="off" spellcheck="false"/>'
  + '<span style="font-size:10px;color:var(--dim)">n/N</span>'
  + '</div>'
  + '<span id="search-count"></span>'
  + '<div class="filter-chips">'
  + '<span class="filter-chip" id="chip-errors">errors only</span>'
  + '</div>'
  overlay.querySelector('#search-input').addEventListener('input', (ev) => {
    SEARCH_QUERY = ev.target.value
    applyFilters()
    updateUrlHash()
  })
  overlay.querySelector('#search-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); navigateHits(ev.shiftKey ? -1 : +1) }
    if (ev.key === 'Escape') { ev.preventDefault(); closeSearch() }
  })
  overlay.querySelector('#chip-errors').addEventListener('click', () => {
    SEARCH_FILTER.errorsOnly = !SEARCH_FILTER.errorsOnly
    overlay.querySelector('#chip-errors').classList.toggle('active', SEARCH_FILTER.errorsOnly)
    applyFilters()
    updateUrlHash()
  })
  return overlay
}

function wireSearchControls() {
  const canvas = document.getElementById('diagram-canvas')
  if (!canvas) return
  const overlay = _buildSearchOverlay()
  canvas.style.position = 'relative'
  canvas.appendChild(overlay)
  // NOTE: global keydown handling (/, n, N) lives in wireDiagramControls()
  // inside TIMELINE_CONTROLS_JS, which calls wireSearchControls() at its end.
  // Do NOT register a duplicate document keydown listener here.
  loadFromUrlHash()
}
`
