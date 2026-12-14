/**
 * ROI badge overlay for the workflow timeline canvas.
 *
 * Browser IIFE export: `TIMELINE_ROI_JS`
 *
 * Functions:
 *   loadRoiData(sid)    — fetches /api/roi.json?session=sid, calls applyRoiOverlay
 *   applyRoiOverlay(rows) — patches SVG <g data-id=nodeId> Task nodes with colored badge
 *   clearRoiOverlay()   — removes all .roi-badge elements
 *   wireRoiControls()   — stub reserved for future event wiring
 *
 * Inject order in web-js.ts:
 *   SEARCH → COST → ANOMALIES → MERGE → ROI → CONTROLS
 *
 * Zero new runtime deps. IIFE is concatenated after TIMELINE_MERGE_JS
 * and before TIMELINE_CONTROLS_JS.
 */

export const TIMELINE_ROI_JS = String.raw`
// ---------------------------------------------------------------------------
// ROI overlay state
// ---------------------------------------------------------------------------
let ROI_ROWS = []

// ---------------------------------------------------------------------------
// clearRoiOverlay — removes all badge elements from the SVG
// ---------------------------------------------------------------------------
function clearRoiOverlay() {
  document.querySelectorAll('.roi-badge').forEach(el => el.remove())
  ROI_ROWS = []
}

// ---------------------------------------------------------------------------
// applyRoiOverlay — patch SVG gnode elements for Task spawns
// ---------------------------------------------------------------------------
function applyRoiOverlay(rows) {
  if (!rows || !rows.length) return
  ROI_ROWS = rows
  const ns = 'http://www.w3.org/2000/svg'
  for (const row of rows) {
    // Task nodes have data-id matching the toolUseId (taskNodeId)
    // Wrap in try/catch: a malformed taskNodeId throws SyntaxError and would
    // abort the entire loop. continue to next row on selector error.
    let g = null
    try {
      g = document.querySelector('g.gnode[data-id="' + row.taskNodeId + '"]')
    } catch {
      continue
    }
    if (!g) continue
    // Remove stale badge to avoid duplicates on re-apply
    const old = g.querySelector('.roi-badge')
    if (old) old.remove()
    const rect = g.querySelector('rect')
    if (!rect) continue
    const rx = parseFloat(rect.getAttribute('x') || '0')
    const ry = parseFloat(rect.getAttribute('y') || '0')
    const rw = parseFloat(rect.getAttribute('width') || '60')

    const badge = document.createElementNS(ns, 'g')
    badge.setAttribute('class', 'roi-badge')

    const circle = document.createElementNS(ns, 'circle')
    const cx = rx + rw - 6
    const cy = ry + 6
    circle.setAttribute('cx', String(cx))
    circle.setAttribute('cy', String(cy))
    circle.setAttribute('r', '6')
    // Green = used, Red = not used, Amber = no child events (unknown)
    const fill = row.toolCalls === 0 ? '#f59e0b'
               : row.outcomeUsed ? '#22c55e'
               : '#ef4444'
    circle.setAttribute('fill', fill)
    circle.setAttribute('title', row.outcomeUsed ? 'ROI: used' : row.toolCalls === 0 ? 'ROI: unknown' : 'ROI: unused')
    badge.appendChild(circle)
    g.appendChild(badge)
  }
}

// ---------------------------------------------------------------------------
// loadRoiData — fetch from /api/roi.json and apply overlay
// ---------------------------------------------------------------------------
function loadRoiData(sessionId) {
  if (!sessionId) return
  fetch('/api/roi.json?session=' + encodeURIComponent(sessionId))
    .then(r => r.json())
    .then(data => {
      applyRoiOverlay(data.rows || [])
    })
    .catch(e => {
      console.error('[roi] failed to load:', e)
    })
}

// ---------------------------------------------------------------------------
// wireRoiControls — stub reserved for future event wiring (click handlers)
// ---------------------------------------------------------------------------
function wireRoiControls() {
  // Reserved for future use — currently no toolbar controls needed.
  // The WIRED_FOR_SESSION block in controls.ts handles load + clear.
}
`
