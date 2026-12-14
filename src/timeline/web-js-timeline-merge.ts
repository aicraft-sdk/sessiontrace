/**
 * Merge-back arrows for the workflow timeline canvas.
 *
 * Pure TS export for testing:
 *   `computeMergeEdgesFromNodes(nodes)` — topology algorithm over node graph
 *
 * Browser IIFE export:
 *   `TIMELINE_MERGE_JS` — draws bezier merge arrows in the SVG post-render.
 *
 * Zero new runtime deps. IIFE is concatenated after TIMELINE_ANOMALIES_JS
 * and before TIMELINE_CONTROLS_JS in web-js.ts.
 *
 * Algorithm:
 *   For each sub-agent node (node.synthetic === 'sub-agent'):
 *     1. Resolve anchor = spawn.isSibling ? spawn.parent : spawn
 *        where spawn = sa.parent
 *     2. Find target = first child of anchor that is neither spawnEdge nor isSibling
 *     3. If no target → last batch, skip
 *     4. Terminal = deepest node in sa's subtree (DFS)
 *     5. Emit edge {fromId: terminal.nodeId, toId: target.nodeId}
 *   After collecting all edges, group by toId.
 *   If any group has > 10 edges → collapse to single fan edge (middle terminal).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MergeEdge {
  fromId: string
  toId: string
  isFan?: boolean
  count?: number
}

// ---------------------------------------------------------------------------
// deepestNode — finds the deepest node in a subtree by depth field
// ---------------------------------------------------------------------------
function deepestNode(root: any): any {
  let best = root
  function walk(n: any) {
    if (typeof n.depth === 'number' && n.depth > best.depth) best = n
    for (const c of (n.children || [])) walk(c)
    for (const s of (n.parallelSiblings || [])) walk(s)
  }
  walk(root)
  return best
}

// ---------------------------------------------------------------------------
// computeRawEdges — one edge per sub-agent (before fan-collapsing)
// ---------------------------------------------------------------------------
function computeRawEdges(nodes: any[]): Array<{ fromId: string; toId: string }> {
  const raw: Array<{ fromId: string; toId: string }> = []
  for (const sa of nodes) {
    if (sa.synthetic !== 'sub-agent') continue

    const spawn = sa.parent
    if (!spawn) continue

    // Resolve anchor: if spawn itself is a sibling, the real anchor is spawn.parent
    const anchor = spawn.isSibling ? spawn.parent : spawn
    if (!anchor) continue

    // Target = first child of anchor that is neither a spawnEdge nor a sibling
    const target = (anchor.children || []).find(
      (c: any) => !c.spawnEdge && !c.isSibling,
    )
    if (!target) continue // last batch — no merge arrow

    const terminal = deepestNode(sa)
    raw.push({ fromId: terminal.nodeId, toId: target.nodeId })
  }
  return raw
}

// ---------------------------------------------------------------------------
// computeMergeEdgesFromNodes — exported pure TS function (used in tests)
// ---------------------------------------------------------------------------
export function computeMergeEdgesFromNodes(nodes: any[]): MergeEdge[] {
  const raw = computeRawEdges(nodes)
  if (raw.length === 0) return []

  // Group by toId to detect fan candidates
  const byTarget = new Map<string, Array<{ fromId: string; toId: string }>>()
  for (const e of raw) {
    const group = byTarget.get(e.toId) ?? []
    group.push(e)
    byTarget.set(e.toId, group)
  }

  const result: MergeEdge[] = []
  for (const [toId, group] of byTarget) {
    if (group.length > 10) {
      // Fan collapse: pick the middle terminal as representative
      const mid = group[Math.floor(group.length / 2)]
      result.push({ fromId: mid.fromId, toId, isFan: true, count: group.length })
    } else {
      for (const e of group) {
        result.push({ fromId: e.fromId, toId: e.toId })
      }
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// TIMELINE_MERGE_JS — browser IIFE string
// ---------------------------------------------------------------------------
export const TIMELINE_MERGE_JS = String.raw`
const MERGE_NODE_W = 200, MERGE_NODE_H = 36

function clearMergeArrows() {
  const svg = document.getElementById('diagram-svg')
  if (!svg) return
  for (const el of svg.querySelectorAll('path.gedge.merge, text.merge-fan-label')) el.remove()
}

function _mergeDeepestNode(root) {
  let best = root
  function walk(n) {
    if (typeof n.depth === 'number' && n.depth > best.depth) best = n
    for (const c of (n.children || [])) walk(c)
    for (const s of (n.parallelSiblings || [])) walk(s)
  }
  walk(root)
  return best
}

function computeMergeEdges() {
  if (!GRAPH_DATA || !GRAPH_DATA.nodes) return []
  const nodes = GRAPH_DATA.nodes
  const raw = []
  for (const sa of nodes) {
    if (sa.synthetic !== 'sub-agent') continue
    const spawn = sa.parent
    if (!spawn) continue
    const anchor = spawn.isSibling ? spawn.parent : spawn
    if (!anchor) continue
    const target = (anchor.children || []).find(c => !c.spawnEdge && !c.isSibling)
    if (!target) continue
    const terminal = _mergeDeepestNode(sa)
    raw.push({ fromId: terminal.nodeId, toId: target.nodeId })
  }
  if (raw.length === 0) return []

  // Group by toId for fan detection
  const byTarget = new Map()
  for (const e of raw) {
    const group = byTarget.get(e.toId) || []
    group.push(e)
    byTarget.set(e.toId, group)
  }
  const result = []
  for (const [toId, group] of byTarget) {
    if (group.length > 10) {
      const mid = group[Math.floor(group.length / 2)]
      result.push({ fromId: mid.fromId, toId, isFan: true, count: group.length })
    } else {
      for (const e of group) result.push({ fromId: e.fromId, toId: e.toId })
    }
  }
  return result
}

function applyMergeArrows() {
  clearMergeArrows()
  if (!GRAPH_DATA || !GRAPH_DATA.nodes || !GRAPH_DATA.byId) return
  const svg = document.getElementById('diagram-svg')
  if (!svg) return
  const zoom = svg.querySelector('g.zoom')
  if (!zoom) return
  const ns = 'http://www.w3.org/2000/svg'
  const edges = computeMergeEdges()
  for (const e of edges) {
    const from = GRAPH_DATA.byId.get(e.fromId), to = GRAPH_DATA.byId.get(e.toId)
    if (!from || !to) continue
    const x1 = from.x + MERGE_NODE_W, y1 = from.y + MERGE_NODE_H / 2
    const x2 = to.x, y2 = to.y + MERGE_NODE_H / 2
    const dx = Math.max(30, Math.abs(x2 - x1) / 2)
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('class', 'gedge merge')
    path.setAttribute('d', 'M' + x1 + ',' + y1 + ' C' + (x1 + dx) + ',' + y1 + ' ' + (x2 - dx) + ',' + y2 + ' ' + x2 + ',' + y2)
    path.setAttribute('marker-end', 'url(#arrow)')
    path.setAttribute('data-from', e.fromId)
    path.setAttribute('data-to', e.toId)
    zoom.appendChild(path)
    if (e.isFan) {
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2 - 10
      const lbl = document.createElementNS(ns, 'text')
      lbl.setAttribute('class', 'merge-fan-label')
      lbl.setAttribute('x', String(mx))
      lbl.setAttribute('y', String(my))
      lbl.setAttribute('text-anchor', 'middle')
      lbl.setAttribute('font-size', '10')
      lbl.setAttribute('fill', '#7b61ff')
      lbl.setAttribute('opacity', '0.7')
      lbl.textContent = e.count + '→'
      zoom.appendChild(lbl)
    }
  }
}

function wireMergeArrows() {
  // Reserved for future merge arrow event wiring (click handlers, etc.)
}
`
