// Pan/zoom + hover/click highlight + right-click context menu + Inspect
// subtree slide-over. Split out from web-js-timeline-diagram.ts so neither
// module exceeds the AGENTS.md 500-LOC cap. They share GRAPH_VIEW /
// GRAPH_DATA / CTX_MENU_NODE / WIRED_FOR_SESSION at runtime because both
// module strings are concatenated into the same emitted <script> block.
export const TIMELINE_CONTROLS_JS = String.raw`
function applyTransform(svg) {
  const g = svg.querySelector('g.zoom')
  if (!g) return
  g.setAttribute('transform', 'translate(' + GRAPH_VIEW.tx + ',' + GRAPH_VIEW.ty + ') scale(' + GRAPH_VIEW.scale + ')')
  const lbl = document.getElementById('diag-zoom-label')
  if (lbl) lbl.textContent = Math.round(GRAPH_VIEW.scale * 100) + '%'
  scheduleCull()
}

function zoomAt(svg, clientX, clientY, factor) {
  const rect = svg.getBoundingClientRect()
  const cx = clientX - rect.left, cy = clientY - rect.top
  const newScale = Math.max(0.1, Math.min(3, GRAPH_VIEW.scale * factor))
  // Keep the point (cx,cy) fixed: cx = tx + scale * worldX  →  worldX = (cx - tx)/scale
  // After update: cx = newTx + newScale * worldX  →  newTx = cx - newScale * worldX
  const wx = (cx - GRAPH_VIEW.tx) / GRAPH_VIEW.scale
  const wy = (cy - GRAPH_VIEW.ty) / GRAPH_VIEW.scale
  GRAPH_VIEW.scale = newScale
  GRAPH_VIEW.tx = cx - newScale * wx
  GRAPH_VIEW.ty = cy - newScale * wy
  applyTransform(svg)
}

function fitView(svg, canvas) {
  const baseW = parseFloat(svg.dataset.baseW), baseH = parseFloat(svg.dataset.baseH)
  if (!baseW || !baseH) return
  const cw = canvas.clientWidth - 40, ch = canvas.clientHeight - 40
  const s = Math.min(cw / baseW, ch / baseH, 1)
  GRAPH_VIEW.scale = Math.max(0.1, s)
  // Centre a diagram that fits; one still wider than the view at the 10% floor starts at its left edge, where every
  // turn begins (centring it showed the empty middle of a very wide diagram: a blank canvas).
  const spare = canvas.clientWidth - baseW * GRAPH_VIEW.scale
  GRAPH_VIEW.tx = spare >= 0 ? spare / 2 : 20
  GRAPH_VIEW.ty = 20
  applyTransform(svg)
}

// First view of a session: the whole width of the graph on screen, at a scale that stays readable (a very wide
// graph starts at 55% and is panned from there), aligned to the top-left.
function fitWidth(svg, canvas) {
  const baseW = parseFloat(svg.dataset.baseW)
  if (!baseW || !canvas.clientWidth) return
  GRAPH_VIEW.scale = Math.max(0.55, Math.min(1, (canvas.clientWidth - 48) / baseW))
  GRAPH_VIEW.tx = 24
  GRAPH_VIEW.ty = 24
}

function wireDiagramControls() {
  const svg = document.getElementById('diagram-svg')
  const canvas = document.getElementById('diagram-canvas')
  if (!svg || !canvas) return
  // Persist pan/zoom across polling refreshes. Only reset when the user
  // opens a different session (or first enters the diagram for this one).
  const sid = (typeof STATE !== 'undefined' && STATE && STATE.selectedSession) || ''
  if (sid !== WIRED_FOR_SESSION) {
    const wasInitialized = WIRED_FOR_SESSION !== null
    GRAPH_VIEW = { tx: 60, ty: 60, scale: 1 }
    fitWidth(svg, canvas)
    WIRED_FOR_SESSION = sid
    // Reset search state when the user switches to a different session.
    // resetSearch is defined in TIMELINE_SEARCH_JS (concatenated before this).
    if (typeof resetSearch === 'function') resetSearch()
    // Only reset cost overlay on session switches, not the initial page load.
    // setCostOverlayMode is defined in TIMELINE_COST_JS (concatenated before this).
    if (wasInitialized && typeof setCostOverlayMode === 'function') setCostOverlayMode('off')
    // Reset anomaly map on first load and session switch so stale badges don't persist.
    // ANOMALY_MAP and applyAnomalyOverlay are defined in TIMELINE_ANOMALIES_JS.
    if (typeof ANOMALY_MAP !== 'undefined') {
      ANOMALY_MAP = new Map()
      if (typeof applyAnomalyOverlay === 'function') applyAnomalyOverlay()
      if (typeof renderAnomalyPanel === 'function') renderAnomalyPanel([])
      if (typeof updateAnomalyToggleLabel === 'function') updateAnomalyToggleLabel()
    }
    // Clear merge arrows on session switch so stale arrows don't persist.
    // clearMergeArrows is defined in TIMELINE_MERGE_JS (concatenated before this).
    if (typeof clearMergeArrows === 'function') clearMergeArrows()
    // Clear ROI badges on session switch so stale badges don't persist.
    // clearRoiOverlay is defined in TIMELINE_ROI_JS (concatenated before this).
    if (typeof clearRoiOverlay === 'function') clearRoiOverlay()
    // M2: clear replay and diff overlays on session switch so stale RAF state
    // and diff highlights don't bleed into a newly selected session.
    // typeof guards make these safe even when the modules aren't wired.
    if (typeof clearReplayOverlay === 'function') clearReplayOverlay()
    if (typeof clearDiffOverlay === 'function') clearDiffOverlay()
    // Clear summary panel on session switch so stale summary doesn't persist.
    // clearSummaryOverlay is defined in TIMELINE_SUMMARY_JS (concatenated before this).
    if (typeof clearSummaryOverlay === 'function') clearSummaryOverlay()
  }
  applyTransform(svg)
  // A new diagram: draw what is in view now, not a frame later.
  cullDiagram(true)

  // Scroll pans (two fingers on a trackpad, or the wheel); pinch, or ⌘/Ctrl + scroll, zooms around the pointer. Every
  // scroll used to zoom by a fixed 10%: a trackpad's stream of small scrolls zoomed wildly and could not pan.
  // Both are applied once per frame.
  let wheelFrame = 0, wheelZoom = 1, wheelAt = null
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault()
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? canvas.clientHeight : 1
    const dx = ev.deltaX * unit, dy = ev.deltaY * unit
    if (ev.ctrlKey || ev.metaKey) {
      wheelZoom *= Math.exp(-Math.max(-20, Math.min(20, dy)) * 0.01) // a pinch step or a wheel notch: at most ±22%
      wheelAt = { x: ev.clientX, y: ev.clientY }
    } else {
      GRAPH_VIEW.tx -= ev.shiftKey && !dx ? dy : dx
      GRAPH_VIEW.ty -= ev.shiftKey && !dx ? 0 : dy
    }
    if (wheelFrame) return
    const flush = () => {
      wheelFrame = 0
      if (wheelZoom !== 1 && wheelAt) { const f = wheelZoom; wheelZoom = 1; zoomAt(svg, wheelAt.x, wheelAt.y, f) }
      else applyTransform(svg)
    }
    if (typeof requestAnimationFrame !== 'function') { flush(); return }
    wheelFrame = requestAnimationFrame(flush)
  }, { passive: false })

  let panning = false, panStart = null
  canvas.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return
    if (ev.target.closest && ev.target.closest('g.gnode')) return
    panning = true
    panStart = { x: ev.clientX, y: ev.clientY, tx: GRAPH_VIEW.tx, ty: GRAPH_VIEW.ty }
    canvas.classList.add('panning')
  })
  // Mice and trackpads can send more moves than the screen draws frames: move the diagram once per frame.
  let panFrame = 0
  window.addEventListener('mousemove', (ev) => {
    if (!panning) return
    GRAPH_VIEW.tx = panStart.tx + (ev.clientX - panStart.x)
    GRAPH_VIEW.ty = panStart.ty + (ev.clientY - panStart.y)
    if (panFrame) return
    if (typeof requestAnimationFrame !== 'function') { applyTransform(svg); return }
    panFrame = requestAnimationFrame(() => { panFrame = 0; applyTransform(svg) })
  })
  window.addEventListener('mouseup', () => {
    if (!panning) return
    panning = false
    canvas.classList.remove('panning')
  })

  document.getElementById('diag-zoom-in')?.addEventListener('click', () => zoomAt(svg, canvas.clientWidth / 2 + canvas.getBoundingClientRect().left, canvas.clientHeight / 2 + canvas.getBoundingClientRect().top, 1.2))
  document.getElementById('diag-zoom-out')?.addEventListener('click', () => zoomAt(svg, canvas.clientWidth / 2 + canvas.getBoundingClientRect().left, canvas.clientHeight / 2 + canvas.getBoundingClientRect().top, 1 / 1.2))
  document.getElementById('diag-zoom-reset')?.addEventListener('click', () => { GRAPH_VIEW = { tx: 60, ty: 60, scale: 1 }; applyTransform(svg) })
  document.getElementById('diag-zoom-fit')?.addEventListener('click', () => fitView(svg, canvas))

  // Hover highlights a node's family. Moving between the parts of one node (rect, text, badge) is not leaving it, and
  // there is no hover highlight while dragging the canvas.
  let hovered = null
  svg.addEventListener('mouseover', (ev) => {
    if (panning) return
    const g = ev.target.closest('g.gnode')
    if (!g || g === hovered) return
    hovered = g
    setHighlight(g.dataset.uuid)
  })
  svg.addEventListener('mouseout', (ev) => {
    const from = ev.target.closest && ev.target.closest('g.gnode')
    const to = ev.relatedTarget && ev.relatedTarget.closest ? ev.relatedTarget.closest('g.gnode') : null
    if (from && from === to) return
    hovered = null
    if (CTX_MENU_NODE || panning) return
    clearHighlight()
  })

  svg.addEventListener('contextmenu', (ev) => {
    const g = ev.target.closest('g.gnode')
    if (!g) return
    ev.preventDefault()
    const id = g.dataset.uuid
    CTX_MENU_NODE = id
    const node = GRAPH_DATA.byId.get(id)
    if (!node) return
    setHighlight(id)
    showContextMenu(ev.clientX, ev.clientY, node)
  })

  // Left-click on a node → open details sidebar; click empty area → close.
  svg.addEventListener('click', (ev) => {
    const g = ev.target.closest('g.gnode')
    if (!g) {
      hideDetails()
      if (!CTX_MENU_NODE) clearHighlight()
      return
    }
    const node = GRAPH_DATA.byId.get(g.dataset.uuid)
    if (node) { setHighlight(node.nodeId); showDetails(node) }
  })

  document.addEventListener('click', (ev) => {
    if (ev.target.closest && ev.target.closest('.ctx-menu')) return
    hideContextMenu()
  })
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      const overlay = document.getElementById('search-overlay')
      if (overlay && overlay.classList.contains('open')) {
        if (typeof closeSearch === 'function') closeSearch()
        return
      }
      hideContextMenu(); hideInspector(); hideDetails(); clearHighlight()
    }
    if (ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA')) return
    if (ev.key === '/') { ev.preventDefault(); if (typeof openSearch === 'function') openSearch() }
    if (ev.key === 'n' && !ev.shiftKey) { ev.preventDefault(); if (typeof navigateHits === 'function') navigateHits(+1) }
    if (ev.key === 'N' && ev.shiftKey) { ev.preventDefault(); if (typeof navigateHits === 'function') navigateHits(-1) }
  })
  if (typeof wireSearchControls === 'function') wireSearchControls()
  // Wire cost overlay controls — defined in TIMELINE_COST_JS (concatenated before this).
  if (typeof wireCostControls === 'function') wireCostControls()
  // Inject anomaly button + panel into the toolbar if not already present.
  // This avoids modifying web-js-timeline-diagram.ts (at 498/500 cap).
  const toolbar = document.querySelector('.diagram-toolbar')
  if (toolbar && !document.getElementById('anomaly-toggle')) {
    const btn = document.createElement('button')
    btn.id = 'anomaly-toggle'
    btn.title = 'Anomaly highlights'
    btn.textContent = '⚠ 0 anomalies'
    toolbar.appendChild(btn)
    // Info button + popover for the anomaly legend (Phase B Change C).
    // Sits right next to the toggle so users can discover what each
    // detector means without leaving the timeline view.
    const info = document.createElement('button')
    info.className = 'anomaly-info-btn'
    info.setAttribute('aria-label', 'What are anomalies')
    info.title = 'What are anomalies'
    info.textContent = 'ⓘ'
    info.onclick = function () { if (typeof toggleAnomalyLegend === 'function') toggleAnomalyLegend(info) }
    toolbar.appendChild(info)
  }
  const diagCanvas = document.getElementById('diagram-canvas')
  if (diagCanvas && !document.querySelector('.anomaly-panel')) {
    const panel = document.createElement('div')
    panel.className = 'anomaly-panel anomaly-panel-hidden'
    // Inside the canvas, floating over it; a press or wheel on the list must not pan or zoom the diagram.
    for (const ev of ['mousedown', 'wheel', 'click', 'contextmenu']) panel.addEventListener(ev, (e) => e.stopPropagation())
    diagCanvas.appendChild(panel)
  }
  // Wire anomaly controls — defined in TIMELINE_ANOMALIES_JS (concatenated before this).
  if (typeof wireAnomalyControls === 'function') wireAnomalyControls()
  // Load anomaly data for the current session.
  if (sid && typeof loadAnomalyData === 'function') loadAnomalyData(sid)
  // Wire and apply merge-back arrows — defined in TIMELINE_MERGE_JS (concatenated before this).
  if (typeof wireMergeArrows === 'function') wireMergeArrows()
  if (typeof applyMergeArrows === 'function') applyMergeArrows()
  // Wire ROI controls and load badge data — defined in TIMELINE_ROI_JS (concatenated before this).
  if (typeof wireRoiControls === 'function') wireRoiControls()
  if (sid && typeof loadRoiData === 'function') loadRoiData(sid)
}

function showDetails(node) {
  hideInspector()
  hideDetails()
  const label = node.synthetic === 'main-agent' ? 'Main Agent'
              : node.synthetic === 'sub-agent' ? 'Sub Agent'
              : (node.toolName || node.hookType)
  const sub = node.synthetic === 'sub-agent' ? (node.subagentLabel || '') : pillSummary(node)
  const fullInput = node.toolInput || ''
  const fullOutput = node.resultPreview || ''
  const promptText = node.prompt || ''
  const parentLink = node.parent
    ? '<a href="#" data-nav="' + escapeHtml(node.parent.nodeId) + '" class="accent">'
        + escapeHtml(node.parent.synthetic === 'main-agent' ? 'Main Agent'
            : node.parent.synthetic === 'sub-agent' ? 'Sub Agent'
            : (node.parent.toolName || node.parent.hookType))
        + '</a> <span style="color:var(--dim)">' + escapeHtml(pillSummary(node.parent).slice(0, 60)) + '</span>'
    : '<span style="color:var(--dim)">(root)</span>'
  function listOf(arr, kind) {
    if (!arr || !arr.length) return ''
    const items = arr.map(c => {
      const lbl = c.synthetic === 'main-agent' ? 'Main Agent'
                : c.synthetic === 'sub-agent' ? 'Sub Agent'
                : (c.toolName || c.hookType)
      return '<li><a href="#" data-nav="' + escapeHtml(c.nodeId) + '" class="accent">' + escapeHtml(lbl) + '</a> <span style="color:var(--dim)">' + escapeHtml(pillSummary(c).slice(0, 60)) + '</span></li>'
    }).join('')
    return '<div class="d-section"><div class="d-h">' + kind + ' (' + arr.length + ')</div><ul class="d-list">' + items + '</ul></div>'
  }
  const wrap = document.createElement('div')
  wrap.className = 'inspector details-pane'
  wrap.innerHTML =
      '<div class="head">'
    +   '<h3>' + escapeHtml(label) + '</h3>'
    +   '<span class="meta">' + escapeHtml(fmtDate(node.ts)) + '</span>'
    +   '<button class="close" id="details-close">close (esc)</button>'
    + '</div>'
    + '<div class="body" style="padding:12px 16px">'
    +   (sub ? '<div class="d-section"><div class="d-h">Summary</div><div>' + escapeHtml(sub) + '</div></div>' : '')
    +   '<div class="d-section"><div class="d-h">Parent</div><div>' + parentLink + '</div></div>'
    +   listOf(node.parallelSiblings, 'Parallel siblings')
    +   listOf((node.children || []).filter(c => !c.isSibling), 'Children')
    +   (promptText ? '<div class="d-section"><div class="d-h">Prompt</div><pre class="d-pre">' + escapeHtml(promptText) + '</pre></div>' : '')
    +   (node.reason ? '<div class="d-section"><div class="d-h">Reason</div><div>' + escapeHtml(node.reason) + '</div></div>' : '')
    +   (node.detail ? '<div class="d-section"><div class="d-h">Detail</div><pre class="d-pre">' + escapeHtml(node.detail) + '</pre></div>' : '')
    +   (fullInput ? '<div class="d-section"><div class="d-h">Input</div><pre class="d-pre">' + escapeHtml(fullInput) + '</pre></div>' : '')
    +   (fullOutput ? '<div class="d-section"><div class="d-h">Output' + (node.resultTrimmed ? (node.resultLoadFailed ? ' <span style="color:var(--warn)">(the rest could not be loaded)</span>' : ' <span class="inline-spinner" aria-hidden="true"></span><span style="color:var(--dim)">loading the rest…</span>') : '') + '</div><pre class="d-pre">' + escapeHtml(fullOutput) + (node.resultTrimmed ? '…' : '') + '</pre></div>' : '')
    +   (typeof getCostTooltip === 'function' && node.toolUseId ? (function() { const ct = getCostTooltip(node.toolUseId); return ct ? '<div class="d-section"><div class="d-h">Cost</div><div style="color:var(--warn)">' + escapeHtml(ct) + '</div></div>' : '' })() : '')
    + '</div>'
  document.body.appendChild(wrap)
  DETAILS_NODE = node
  showDetailsWhenFull(node)
  document.getElementById('details-close')?.addEventListener('click', hideDetails)
  wrap.addEventListener('click', (ev) => {
    const a = ev.target.closest && ev.target.closest('a[data-nav]')
    if (!a) return
    ev.preventDefault()
    const target = GRAPH_DATA.byId.get(a.dataset.nav)
    if (target) { setHighlight(target.nodeId); showDetails(target) }
  })
  // Load AI summary from cache if available. loadSummaryForNode is defined in
  // TIMELINE_SUMMARY_JS (concatenated before CONTROLS). typeof guard is safe.
  const sid2 = (typeof STATE !== 'undefined' && STATE && STATE.selectedSession) || ''
  if (sid2 && typeof loadSummaryForNode === 'function') loadSummaryForNode(sid2, wrap)
}
function hideDetails() {
  DETAILS_NODE = null
  for (const i of document.querySelectorAll('.inspector.details-pane')) i.remove()
}

// Node and edge lookups for one rendered diagram, built once per <svg> (a re-render makes a new one). Hover and overlay
// code used to scan the whole SVG (tens of thousands of elements on a long session) on every pointer move.
const DIAGRAM_INDEX = new WeakMap()
function diagramIndex(svg) {
  let idx = DIAGRAM_INDEX.get(svg)
  if (idx) return idx
  idx = { byUuid: new Map(), byId: new Map(), edgesFrom: new Map() }
  for (const g of svg.querySelectorAll('g.gnode')) {
    if (g.dataset.uuid) idx.byUuid.set(g.dataset.uuid, g)
    if (g.dataset.id) idx.byId.set(g.dataset.id, g)
  }
  for (const p of svg.querySelectorAll('path.gedge')) {
    const list = idx.edgesFrom.get(p.dataset.from) || []
    list.push(p)
    idx.edgesFrom.set(p.dataset.from, list)
  }
  DIAGRAM_INDEX.set(svg, idx)
  return idx
}

// What the current highlight lit, so clearing it touches only those elements. The rest of the diagram is dimmed by
// the .highlighting class on the <svg> (CSS), not per node, so search dimming, cost and anomaly overlays stay as they are.
let HIGHLIT = []
let HIGHLIT_UUID = null // kept so the highlight survives the nodes in view being redrawn (cullDiagram)
function setHighlight(uuid) {
  const svg = document.getElementById('diagram-svg')
  if (!svg || !uuid || !GRAPH_DATA) return
  const node = GRAPH_DATA.byId.get(uuid)
  if (!node) return
  const family = new Set([uuid])
  if (node.parent) family.add(node.parent.nodeId)
  for (const c of (node.children || [])) family.add(c.nodeId)
  for (const s of (node.parallelSiblings || [])) family.add(s.nodeId)
  const idx = diagramIndex(svg)
  for (const el of HIGHLIT) el.classList.remove('hot')
  HIGHLIT = []
  for (const id of family) {
    const g = idx.byUuid.get(id)
    if (g) HIGHLIT.push(g)
    for (const p of (idx.edgesFrom.get(id) || [])) if (family.has(p.dataset.to)) HIGHLIT.push(p)
  }
  for (const el of HIGHLIT) el.classList.add('hot')
  HIGHLIT_UUID = uuid
  svg.classList.add('highlighting')
}
function clearHighlight() {
  for (const el of HIGHLIT) el.classList.remove('hot')
  HIGHLIT = []
  HIGHLIT_UUID = null
  const svg = document.getElementById('diagram-svg')
  if (svg) svg.classList.remove('highlighting')
}

// Centre+zoom to the node with the given nodeId. Used by the Top-10 cost panel.
function centreNode(nodeId) {
  if (!GRAPH_DATA) return
  const node = GRAPH_DATA.byId.get(nodeId)
  if (!node) return
  const svg = document.getElementById('diagram-svg')
  const canvas = document.getElementById('diagram-canvas')
  if (!svg || !canvas) return
  const NODE_W = 200, NODE_H = 36
  const targetX = node.x + NODE_W / 2
  const targetY = node.y + NODE_H / 2
  const s = Math.min(2, Math.max(0.5, GRAPH_VIEW.scale))
  GRAPH_VIEW.scale = s
  GRAPH_VIEW.tx = canvas.clientWidth / 2 - targetX * s
  GRAPH_VIEW.ty = canvas.clientHeight / 2 - targetY * s
  applyTransform(svg)
  setHighlight(nodeId)
}

function showContextMenu(x, y, node) {
  hideContextMenu()
  const subtreeSize = countSubtree(node)
  const menu = document.createElement('div')
  menu.className = 'ctx-menu'
  menu.innerHTML =
      '<div class="header">' + escapeHtml(node.toolName || node.hookType) + '</div>'
    + '<div class="item" data-act="inspect">🔍 Inspect subtree<span class="kbd">' + subtreeSize + ' nodes</span></div>'
    + '<div class="item" data-act="copy-id">⧉ Copy node id</div>'
    + '<div class="sep"></div>'
    + '<div class="item" data-act="zoom-here">⤢ Zoom to subtree</div>'
  document.body.appendChild(menu)
  menu.style.left = Math.min(x, window.innerWidth - 230) + 'px'
  menu.style.top  = Math.min(y, window.innerHeight - 200) + 'px'
  menu.addEventListener('click', (ev) => {
    const it = ev.target.closest('.item')
    if (!it) return
    const act = it.dataset.act
    if (act === 'inspect') showInspector(node)
    else if (act === 'copy-id') navigator.clipboard?.writeText(node.nodeId)
    else if (act === 'zoom-here') zoomToSubtree(node)
    hideContextMenu()
  })
}
function hideContextMenu() {
  CTX_MENU_NODE = null
  for (const m of document.querySelectorAll('.ctx-menu')) m.remove()
}

function countSubtree(node) {
  let n = 1
  for (const c of (node.children || [])) n += countSubtree(c)
  for (const s of (node.parallelSiblings || [])) n += countSubtree(s)
  return n
}

function flattenSubtree(node, depth, out) {
  out.push({ node, depth })
  // Walk parallel siblings first (they ran in the same batch as the anchor)
  // then the spine successors. The result is chronological + readable.
  for (const s of (node.parallelSiblings || [])) flattenSubtree(s, depth + 1, out)
  for (const c of (node.children || [])) flattenSubtree(c, depth + 1, out)
  return out
}

function zoomToSubtree(node) {
  const flat = flattenSubtree(node, 0, [])
  let xMin = 1e9, yMin = 1e9, xMax = -1e9, yMax = -1e9
  for (const { node: n } of flat) {
    if (n.x < xMin) xMin = n.x
    if (n.y < yMin) yMin = n.y
    if (n.x + 200 > xMax) xMax = n.x + 200
    if (n.y + 36  > yMax) yMax = n.y + 36
  }
  const svg = document.getElementById('diagram-svg')
  const canvas = document.getElementById('diagram-canvas')
  if (!svg || !canvas) return
  const w = xMax - xMin + 80, h = yMax - yMin + 60
  const s = Math.max(0.1, Math.min(2, Math.min(canvas.clientWidth / w, canvas.clientHeight / h)))
  GRAPH_VIEW.scale = s
  GRAPH_VIEW.tx = (canvas.clientWidth - (xMax + xMin) * s) / 2
  GRAPH_VIEW.ty = (canvas.clientHeight - (yMax + yMin) * s) / 2
  applyTransform(svg)
}

function showInspector(node) {
  hideInspector()
  const flat = flattenSubtree(node, 0, [])
  const rows = flat.map(({ node: n, depth }) => {
    const label = n.toolName || n.hookType
    const sum = (n.synthetic ? '(synthetic root)' : (summarize(n) || '').replace(/\s+/g, ' ').slice(0, 220))
    const tcol = nodeColor(n)
    const status = n.resultStatus === 'ok' ? '<span style="color:#5ef58c">✓</span>'
                 : n.resultStatus === 'error' ? '<span style="color:#f55b5b">✗</span>' : ''
    const indent = '  '.repeat(depth)
    return '<tr>'
      + '<td class="ts">' + fmtTime(n.ts) + '</td>'
      + '<td class="depth">' + escapeHtml(indent) + status + '</td>'
      + '<td class="tool" style="color:' + tcol + ';font-weight:600">' + escapeHtml(label) + '</td>'
      + '<td class="summary">' + escapeHtml(sum) + '</td>'
      + '</tr>'
  }).join('')
  const wrap = document.createElement('div')
  wrap.className = 'inspector'
  const rootLabel = node.toolName || node.hookType
  wrap.innerHTML =
      '<div class="head">'
    +   '<h3>Inspect subtree</h3>'
    +   '<code style="color:var(--dim);font-size:11px">' + escapeHtml(rootLabel) + '</code>'
    +   '<span class="meta">' + flat.length + ' nodes (incl. root) · linear, time order</span>'
    +   '<button class="close" id="inspector-close">close (esc)</button>'
    + '</div>'
    + '<div class="body timeline-list">'
    +   '<table><thead><tr><th>time</th><th></th><th>event/tool</th><th>summary</th></tr></thead>'
    +   '<tbody>' + rows + '</tbody></table>'
    + '</div>'
  document.body.appendChild(wrap)
  document.getElementById('inspector-close')?.addEventListener('click', () => hideInspector())
}
function hideInspector() {
  for (const i of document.querySelectorAll('.inspector')) i.remove()
}
`
