// Viewport culling for the session diagram, and the full tool outputs the timeline leaves out. Concatenated before
// TIMELINE_CONTROLS_JS into the same <script>: applyTransform (controls) calls scheduleCull, wireDiagramControls calls
// cullDiagram(true), showDetails calls showDetailsWhenFull, and renderSessionDiagramView (diagram) fills DIAGRAM_ITEMS.
export const TIMELINE_CULL_JS = String.raw`
// Markup and box of every divider, edge and node of the current diagram, in drawing order.
let DIAGRAM_ITEMS = null

// Only the dividers, edges and nodes near the view are in the page (DIAGRAM_ITEMS holds them all): the visible area
// plus one view's width and height on every side, so a drag redraws once per screen it crosses, not per frame.
let CULL_RECT = null
let CULL_PENDING = false
function scheduleCull() {
  if (CULL_PENDING) return
  CULL_PENDING = true
  const run = () => { CULL_PENDING = false; cullDiagram(false) }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  else run()
}
function cullDiagram(force) {
  const svg = document.getElementById('diagram-svg')
  const canvas = document.getElementById('diagram-canvas')
  const layer = svg && svg.querySelector('g.cull')
  if (!layer || !canvas || !DIAGRAM_ITEMS) return
  const s = GRAPH_VIEW.scale || 1
  const w = canvas.clientWidth || 1200, h = canvas.clientHeight || 800
  const vx0 = -GRAPH_VIEW.tx / s, vy0 = -GRAPH_VIEW.ty / s
  const vx1 = vx0 + w / s, vy1 = vy0 + h / s
  const R = CULL_RECT
  if (!force && R && R.layer === layer && vx0 >= R.x0 && vy0 >= R.y0 && vx1 <= R.x1 && vy1 <= R.y1) return
  const mx = vx1 - vx0, my = vy1 - vy0
  const r = { layer, x0: vx0 - mx, y0: vy0 - my, x1: vx1 + mx, y1: vy1 + my }
  let html = ''
  for (const it of DIAGRAM_ITEMS) if (it.x1 >= r.x0 && it.x0 <= r.x1 && it.y1 >= r.y0 && it.y0 <= r.y1) html += it.html
  layer.innerHTML = html
  CULL_RECT = r
  DIAGRAM_INDEX.delete(svg)
  afterDiagramCull()
}
// The nodes in the page changed: put back what the overlays had drawn on them.
function afterDiagramCull() {
  if (typeof ANOMALY_MARKED !== 'undefined') ANOMALY_MARKED = []
  if (typeof applyFilters === 'function') applyFilters()
  if (typeof getCostOverlayMode === 'function' && getCostOverlayMode() !== 'off' && typeof applyCostOverlay === 'function') applyCostOverlay()
  if (typeof applyAnomalyOverlay === 'function') applyAnomalyOverlay()
  if (typeof ROI_ROWS !== 'undefined' && ROI_ROWS.length && typeof applyRoiOverlay === 'function') applyRoiOverlay(ROI_ROWS)
  HIGHLIT = []
  if (HIGHLIT_UUID) setHighlight(HIGHLIT_UUID)
}
// The canvas can grow without a pan or zoom (window resize): check that the drawn area still covers the view.
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('resize', () => scheduleCull())

// The timeline loads with tool outputs cut to a preview (?outputs=preview). Opening a node whose output was cut loads
// the session's full outputs once (kept per session, so a re-render of the diagram reuses them), fills the node, and
// shows the details again if that node is still open.
let FULL_OUTPUTS = { session: null, promise: null }
function loadFullOutputs(sessionId) {
  if (FULL_OUTPUTS.session === sessionId && FULL_OUTPUTS.promise) return FULL_OUTPUTS.promise
  const promise = fetch(sessionEventsUrl(sessionId, false))
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() })
    .then((events) => {
      const outputs = new Map()
      for (const e of events) if (e.hookType === 'PostToolUse' && e.toolUseId) outputs.set(e.toolUseId, e.toolOutput || '')
      return outputs
    })
    .catch((e) => { console.warn('[timeline] full outputs failed to load:', e); FULL_OUTPUTS = { session: null, promise: null }; return null })
  FULL_OUTPUTS = { session: sessionId, promise }
  return promise
}
let DETAILS_NODE = null
let FULL_RETRY_PAUSED = null
function showDetailsWhenFull(node) {
  const sid = (typeof STATE !== 'undefined' && STATE && STATE.selectedSession) || ''
  if (FULL_RETRY_PAUSED === node) { FULL_RETRY_PAUSED = null; return }
  if (!node.resultTrimmed || !sid) return
  loadFullOutputs(sid).then((outputs) => {
    if (!outputs || !outputs.has(node.toolUseId)) {
      // Say so instead of "loading the rest…" forever. The redraw must not fetch again (that would loop through
      // showDetails); the next time the user opens the node it tries again, since a failed load is not kept.
      node.resultLoadFailed = true
      if (DETAILS_NODE === node) { FULL_RETRY_PAUSED = node; showDetails(node) }
      return
    }
    node.resultLoadFailed = false
    node.resultPreview = outputs.get(node.toolUseId)
    node.resultTrimmed = false
    if (DETAILS_NODE === node) showDetails(node)
  })
}
`
