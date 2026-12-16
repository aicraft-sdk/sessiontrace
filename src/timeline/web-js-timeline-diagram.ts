// Canvas-style graph view of a session. The whole graph is rendered
// inside a single <g class="zoom"> so pan/zoom is just a transform
// update — no per-node math, no re-layout.
//
// Workflow shape:
//   - Each user prompt is followed by a synthetic "Main Agent" node;
//     the assistant's tool calls hang off Main Agent (not the prompt).
//   - Tool calls bucket by entry uuid (events sharing the assistant
//     message uuid ran in parallel). Consecutive same-tool batches
//     within 3s are merged so visually-parallel dispatches that
//     Claude Code split across messages still read as one column.
//   - Each subagent spawn (Task/Agent) gets a "Sub Agent" wrapper;
//     the subagent's events run the same chain logic underneath.
//   - PostToolUse is folded into its PreToolUse as a status badge.
//   - Local-command pseudo-prompts (/model, command-name wrappers,
//     command-stdout/stderr/caveat) are filtered out of the graph.
//   - Tool inputs are summarized per-tool with project-relative paths
//     instead of full absolute paths or raw JSON.
//
// Pan/zoom + interactions live in web-js-timeline-controls.ts so
// neither module exceeds the AGENTS.md 500-LOC cap. Both module
// strings are concatenated into the same emitted <script>.
export const TIMELINE_DIAGRAM_JS = String.raw`
let GRAPH_VIEW = { tx: 60, ty: 60, scale: 1 }
let GRAPH_DATA = null
let CTX_MENU_NODE = null
let WIRED_FOR_SESSION = null

// ---- Helpers --------------------------------------------------------------

function isLocalCommandPrompt(e) {
  if (e.hookType !== 'UserPromptSubmit') return false
  const p = (e.prompt || '').replace(/^\s+/, '')
  return /^<(local-command|command-name|command-message|command-args)/.test(p)
}

function projRel(path, cwd) {
  if (typeof path !== 'string') return path == null ? '' : String(path)
  if (cwd && path.indexOf(cwd) === 0) return path.slice(cwd.length).replace(/^\//, '')
  // Fallback 1: match a known top-level project marker (src/, tests/, …)
  const m = path.match(/\/(src|tests|docs|public|app|lib|pkg|cmd|api|scripts|tools|server|client|packages|deploy)\//)
  if (m) return path.slice(path.indexOf(m[0]) + 1)
  // Fallback 2: strip /Users/<name>/ then any "Desktop/projects/<proj>/" prefix
  const home = path.match(/^\/Users\/[^/]+\/(.+)$/)
  if (home) {
    let rest = home[1]
    const proj = rest.match(/^(?:Desktop\/)?(?:projects?\/)?([^/]+\/(.+))$/)
    if (proj && proj[2]) return proj[2]
    return rest
  }
  return path
}

function collectPathsFromInput(inp) {
  if (!inp || typeof inp !== 'object') return []
  const out = []
  if (typeof inp.file_path === 'string') out.push(inp.file_path)
  if (typeof inp.path === 'string') out.push(inp.path)
  if (typeof inp.notebook_path === 'string') out.push(inp.notebook_path)
  if (Array.isArray(inp.file_paths)) for (const p of inp.file_paths) if (typeof p === 'string') out.push(p)
  if (Array.isArray(inp.paths)) for (const p of inp.paths) if (typeof p === 'string') out.push(p)
  return out
}

function basename(path) {
  if (typeof path !== 'string') return ''
  const i = path.lastIndexOf('/')
  return i >= 0 ? path.slice(i + 1) : path
}

// Compact summary for the pill body. We deliberately strip detail —
// just the action verb / filename / pattern. Full input lives in the
// click-to-open details sidebar.
function pillSummary(n) {
  if (n.synthetic === 'main-agent') return 'orchestrator'
  if (n.synthetic === 'sub-agent') {
    const lbl = n.subagentLabel || ''
    const i = lbl.indexOf(':')
    return i > 0 ? lbl.slice(0, i) : lbl  // just the subagent_type, drop description
  }
  if (n.synthetic === 'session-start') return ''
  if (n.hookType === 'UserPromptSubmit') {
    const p = (n.prompt || '').replace(/^\s+/, '')
    if (p.indexOf('<command-name>') === 0) return 'command'
    if (p.indexOf('<') === 0) return 'system'
    if (!p) return 'prompt'
    return 'prompt'
  }
  if (n.hookType === 'SessionStart') return n.sessionSource || ''
  if (n.hookType === 'Stop') return n.reason && n.reason !== 'completed' ? n.reason : ''
  if (n.hookType === 'StopFailure' || n.hookType === 'SessionEnd' || n.hookType === 'Notification'
      || n.hookType === 'PreCompact' || n.hookType === 'PostCompact') return n.reason || ''
  if (n.hookType === 'SubagentStart' || n.hookType === 'SubagentStop') return [n.agentType, n.reason].filter(Boolean).join(' · ')
  if (n.hookType === 'AgentResponse') return (n.detail || '').slice(0, 40)
  const t = n.toolName, raw = n.toolInput
  if (!raw) return ''
  let inp; try { inp = JSON.parse(raw) } catch { return String(raw).slice(0, 40) }
  if (!inp || typeof inp !== 'object') return String(raw).slice(0, 40)
  const paths = collectPathsFromInput(inp)
  if (paths.length > 1) return paths.length + ' files'
  if (t === 'Read' || t === 'Edit' || t === 'Write' || t === 'NotebookEdit') {
    return basename(paths[0] || '')
  }
  if (t === 'MultiEdit') {
    const edits = Array.isArray(inp.edits) ? inp.edits.length : 0
    return basename(inp.file_path || '') + (edits ? ' · ' + edits + ' edits' : '')
  }
  if (t === 'Bash' || t === 'BashOutput') {
    const cmd = String(inp.command || '').replace(/^\s+/, '')
    const head = cmd.split(/\s+/, 1)[0] || ''
    return head.slice(0, 24) + (cmd.length > head.length ? ' …' : '')
  }
  if (t === 'Glob' || t === 'Grep') return String(inp.pattern || '').slice(0, 40)
  if (t === 'Task' || t === 'Agent') {
    return inp.subagent_type || 'agent'  // just the action — description in details
  }
  if (t === 'WebFetch') {
    try { return new URL(inp.url || '').hostname } catch { return String(inp.url || '').slice(0, 40) }
  }
  if (t === 'WebSearch') return String(inp.query || '').slice(0, 40)
  if (t === 'TodoWrite') return (Array.isArray(inp.todos) ? inp.todos.length : 0) + ' todos'
  if (paths.length === 1) return basename(paths[0])
  const keys = Object.keys(inp)
  if (keys.length === 1) {
    const v = inp[keys[0]]
    return (typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 40)
  }
  return keys.length + ' fields'
}

function nodeLabel(n) {
  if (n.synthetic === 'main-agent') return 'Main Agent'
  if (n.synthetic === 'sub-agent') return 'Sub Agent'
  if (n.synthetic === 'session-start') return 'SessionStart'
  return n.toolName || n.hookType
}

function nodeColor(n) {
  if (n.synthetic === 'main-agent') return '#5b9ef5'
  if (n.synthetic === 'sub-agent') return '#c97bff'
  if (n.synthetic === 'session-start') return '#5ef58c'
  const t = n.toolName, h = n.hookType
  if (t === 'Read') return '#5ef58c'
  if (t === 'Edit' || t === 'Write' || t === 'NotebookEdit' || t === 'MultiEdit') return '#ff8c42'
  if (t === 'Bash' || t === 'BashOutput') return '#f55b5b'
  if (t === 'Grep' || t === 'Glob') return '#5be0e0'
  if (t === 'Task' || t === 'Agent') return '#c97bff'
  if (t === 'WebFetch' || t === 'WebSearch') return '#f5d05b'
  if (t === 'TodoWrite' || (t && t.indexOf('Task') === 0)) return '#5b9ef5'
  if (t && t.indexOf('mcp__') === 0) return '#aaaaaa'
  if (h === 'SessionStart') return '#5ef58c'
  if (h === 'Stop' || h === 'StopFailure') return '#f55b5b'
  if (h === 'SessionEnd') return '#5ef58c'
  if (h === 'SubagentStart' || h === 'SubagentStop') return '#c97bff'
  if (h === 'PreCompact' || h === 'PostCompact') return '#5b9ef5'
  if (h === 'Notification') return '#f5d05b'
  if (h === 'UserPromptSubmit') return '#ffd700'
  return '#7d8590'
}

// ---- Graph build ---------------------------------------------------------

function nodeIdFor(e, idx) {
  if (e.hookType === 'PreToolUse'  && e.toolUseId) return 'tu-' + e.toolUseId
  if (e.hookType === 'PostToolUse' && e.toolUseId) return 'tr-' + e.toolUseId
  return 'e-' + idx + '-' + (e.uuid || 'x') + '-' + e.hookType
}

function buildGraph(events) {
  // 1. Sort + dedupe. Same toolUseId can appear in both the parent's
  //    transcript and the spawned subagent's transcript — keep the first
  //    occurrence only. Filter local-command pseudo-prompts. Dedupe
  //    consecutive prompts that share an entry uuid (synthesizer can
  //    emit the same prompt twice for entries with multiple text blocks).
  const sorted = events.slice().sort((a, b) => (a.ts || '').localeCompare(b.ts || ''))
  const seenIds = new Set(), seenPromptUuids = new Set(), nodes = []
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]
    const id = nodeIdFor(e, i)
    if (seenIds.has(id)) continue
    if (isLocalCommandPrompt(e)) continue
    if (e.hookType === 'UserPromptSubmit' && e.uuid) {
      if (seenPromptUuids.has(e.uuid)) continue
      seenPromptUuids.add(e.uuid)
    }
    seenIds.add(id)
    nodes.push(Object.assign({}, e, {
      nodeId: id, parent: null, children: [], parallelSiblings: [],
      depth: 0, x: 0, y: 0, subtreeH: 1, resultStatus: null, resultPreview: null,
    }))
  }

  // 2. Pair PostToolUse into PreToolUse as a status badge.
  const useByToolId = new Map()
  for (const n of nodes) if (n.hookType === 'PreToolUse' && n.toolUseId) useByToolId.set(n.toolUseId, n)
  for (const n of nodes) {
    if (n.hookType !== 'PostToolUse' || !n.toolUseId) continue
    const u = useByToolId.get(n.toolUseId)
    if (!u) continue
    u.resultStatus = n.isError || (n.toolOutput && /"?is_error"?\s*:\s*true/i.test(n.toolOutput)) ? 'error' : 'ok'
    u.resultPreview = n.toolOutput || ''
    if (n.toolOutputTrimmed) u.resultTrimmed = true
  }
  const visible = nodes.filter(n => n.hookType !== 'PostToolUse')
  const byId = new Map(visible.map(n => [n.nodeId, n]))

  // 3. Bucket by agent.
  const byAgent = { main: [] }
  for (const n of visible) {
    const aid = n.agentId || 'main'
    if (!byAgent[aid]) byAgent[aid] = []
    byAgent[aid].push(n)
  }

  // 4. Bucket lane events by entry uuid (true parallel batch). Then merge
  //    consecutive same-tool buckets emitted within 3s into one batch — a
  //    safety net for sessions where Claude Code split parallel dispatches
  //    across multiple assistant messages.
  function organizeChain(laneEvents, laneRoot) {
    if (!laneEvents.length) return
    const buckets = []
    const byUuid = new Map()
    for (const e of laneEvents) {
      const k = e.uuid || ('singleton-' + e.nodeId)
      let b = byUuid.get(k)
      if (!b) { b = { events: [], firstTs: e.ts, lastTs: e.ts, toolName: e.toolName }; byUuid.set(k, b); buckets.push(b) }
      b.events.push(e)
      if (e.ts && (!b.firstTs || e.ts < b.firstTs)) b.firstTs = e.ts
      if (e.ts && (!b.lastTs || e.ts > b.lastTs)) b.lastTs = e.ts
    }
    buckets.sort((a, b) => (a.firstTs || '').localeCompare(b.firstTs || ''))
    // Merge consecutive same-tool buckets so a series of dispatches that
    // Claude Code split across messages still reads as one parallel batch.
    // Task/Agent get a much wider window (subagent dispatches have a longer
    // think-time gap than Read/Grep/Bash) so a fan-out of 3-5 subagents
    // launched within ~30s collapses into one column instead of chaining.
    const merged = []
    const WINDOW_TOOL = 3000
    const WINDOW_AGENT = 30000
    for (const b of buckets) {
      const prev = merged[merged.length - 1]
      const sameTool = prev && prev.toolName && b.toolName && prev.toolName === b.toolName
      const isAgent = b.toolName === 'Task' || b.toolName === 'Agent'
      const window = isAgent ? WINDOW_AGENT : WINDOW_TOOL
      const closeTime = prev && b.firstTs && prev.lastTs
        && (Date.parse(b.firstTs) - Date.parse(prev.lastTs)) < window
      if (sameTool && closeTime) {
        for (const ev of b.events) prev.events.push(ev)
        if (b.lastTs && b.lastTs > prev.lastTs) prev.lastTs = b.lastTs
      } else {
        merged.push(b)
      }
    }
    for (const b of merged) b.events.sort((a, b) => (a.ts || '').localeCompare(b.ts || ''))
    let prev = laneRoot
    for (const b of merged) {
      const anchor = b.events[0]
      if (prev) { anchor.parent = prev; prev.children.push(anchor) }
      for (let i = 1; i < b.events.length; i++) {
        const sib = b.events[i]
        sib.parent = anchor
        sib.isSibling = true
        anchor.parallelSiblings.push(sib)
      }
      prev = anchor
    }
  }

  // Build main-agent turns. Each turn root gets a synthetic "Main Agent"
  // node inserted between the prompt and its tool chain — matches the
  // mental model "user spoke, then the orchestrator did things."
  const roots = []
  let curRoot = null, curMainAgent = null, curItems = []
  function makeMainAgent(parent) {
    const ma = {
      nodeId: 'main-agent-' + parent.nodeId,
      hookType: 'MainAgent', toolName: null, toolInput: null,
      ts: parent.ts, cwd: parent.cwd, sessionId: parent.sessionId,
      parent: parent, children: [], parallelSiblings: [],
      depth: 0, x: 0, y: 0, subtreeH: 1, synthetic: 'main-agent',
    }
    parent.children.push(ma)
    visible.push(ma); byId.set(ma.nodeId, ma)
    return ma
  }
  function closeTurn() {
    if (!curRoot) return
    if (curItems.length) organizeChain(curItems, curMainAgent || curRoot)
    roots.push(curRoot)
    curRoot = null; curMainAgent = null; curItems = []
  }
  for (const n of byAgent.main) {
    const turnEnd = n.hookType === 'Stop' || n.hookType === 'StopFailure' || n.hookType === 'SessionEnd'
    if (n.hookType === 'UserPromptSubmit' || n.hookType === 'SessionStart' || turnEnd) {
      closeTurn()
      curRoot = n
      curMainAgent = turnEnd ? null : makeMainAgent(n)
      curItems = []
    } else {
      if (!curRoot) {
        const synth = { nodeId: 'synthetic-start-' + n.nodeId, hookType: 'SessionStart', ts: n.ts,
                        toolName: null, toolInput: null, parent: null, children: [], parallelSiblings: [],
                        depth: 0, x: 0, y: 0, subtreeH: 1, synthetic: 'session-start' }
        visible.unshift(synth); byId.set(synth.nodeId, synth)
        curRoot = synth
        curMainAgent = makeMainAgent(curRoot)
      }
      curItems.push(n)
    }
  }
  closeTurn()

  // 5. Subagents: find spawn (most recent Task/Agent before subagent's first
  //    ts in any other lane). Insert a synthetic "Sub Agent" wrapper between
  //    the spawn and the subagent's own chain. The dashed-purple branch
  //    edge stays so the spawn relationship reads at a glance.
  const subAids = Object.keys(byAgent).filter(a => a !== 'main')
  subAids.sort((a, b) => {
    const at = (byAgent[a][0] && byAgent[a][0].ts) || ''
    const bt = (byAgent[b][0] && byAgent[b][0].ts) || ''
    return at.localeCompare(bt)
  })
  for (const aid of subAids) {
    const subEvs = byAgent[aid]
    if (!subEvs.length) continue
    const first = subEvs[0]
    let spawn = null
    for (const cand of visible) {
      if (cand.agentId === aid) continue
      if (cand.hookType !== 'PreToolUse') continue
      if (cand.toolName !== 'Task' && cand.toolName !== 'Agent') continue
      if (cand.ts && first.ts && cand.ts <= first.ts) {
        if (!spawn || cand.ts > spawn.ts) spawn = cand
      }
    }
    if (spawn) {
      let label = aid.slice(0, 12)
      try {
        const inp = JSON.parse(spawn.toolInput || '{}')
        const t = inp.subagent_type || 'agent'
        const desc = inp.description ? ': ' + String(inp.description).slice(0, 30) : ''
        label = t + desc
      } catch (e) {}
      const sa = {
        nodeId: 'sub-agent-' + aid, hookType: 'SubAgent', toolName: null, toolInput: null,
        ts: first.ts, cwd: first.cwd, sessionId: first.sessionId,
        parent: spawn, children: [], parallelSiblings: [],
        depth: 0, x: 0, y: 0, subtreeH: 1, synthetic: 'sub-agent',
        subagentLabel: label, spawnEdge: true,
      }
      // Put the Sub Agent at the FRONT of the spawn's children. With
      // tight-stacking layout, the first child aligns with its parent's
      // row — so the Anchor → Sub Agent edge becomes a short, horizontal,
      // uncrossed line. Any "next batch in the main chain" sibling already
      // present in spawn.children gets pushed to subsequent rows; that's a
      // worse spot for it but the subagent visualization is the priority.
      spawn.children.unshift(sa)
      visible.push(sa); byId.set(sa.nodeId, sa)
      organizeChain(subEvs, sa)
    } else {
      organizeChain(subEvs, null)
      first.parent = null
      roots.push(first)
    }
  }

  return { nodes: visible, byId, roots }
}

// ---- Tidy-tree layout ----------------------------------------------------

// Walker-style layout. Each subtree returns its used vertical span; siblings
// stack with their own bands; spine children of an anchor align with the
// anchor's row so a linear chain reads as one horizontal band. When an anchor
// has parallel siblings, each sibling gets its own band — its (Sub Agent +
// downstream chain) all stay on the same Y, so curved edges from anchor to
// SubAgent don't cross neighbour bands.
function layoutForest(roots, opts) {
  const COL_W = opts.colW, ROW_H = opts.rowH, TURN_GAP = opts.turnGap || ROW_H * 1.5

  function place(node, depth, top) {
    node.depth = depth
    node.x = depth * COL_W
    node.y = top
    let bottom = top + ROW_H

    // Spine children at depth+1: first child aligns with this row; subsequent
    // children stack below it, each consuming its own subtree height.
    const kids = node.children || []
    if (kids.length) {
      let kidTop = top
      for (const c of kids) {
        const h = place(c, depth + 1, kidTop)
        kidTop += h
      }
      if (kidTop > bottom) bottom = kidTop
    }

    // Parallel siblings: always 1 row apart from the anchor (and each other),
    // regardless of how deep their subtrees go. Each sibling's chain extends
    // right on its own row. When chains have their own parallel batches the
    // subtrees can visually overlap deeper in — that's the trade we make to
    // keep the Anchor → SubAgent edges short and uncrossed.
    const subs = node.parallelSiblings || []
    if (subs.length) {
      let sibTop = top + ROW_H
      for (const s of subs) {
        const h = place(s, depth, sibTop)
        if (sibTop + h > bottom) bottom = sibTop + h
        sibTop += ROW_H
      }
    }

    node.subtreeH = bottom - top
    return bottom - top
  }

  let cursorY = 0
  const turnGapEdges = []  // y-coords where a turn ends (for the divider lines)
  for (const r of roots) {
    const h = place(r, 0, cursorY)
    cursorY += Math.max(h, ROW_H)
    cursorY += TURN_GAP
    turnGapEdges.push(cursorY - TURN_GAP / 2)
  }
  return { totalH: cursorY, turnGapEdges }
}

// ---- Render --------------------------------------------------------------

function renderSessionDiagramView(events) {
  const NODE_W = 200, NODE_H = 36, COL_W = 240, ROW_H = 42
  GRAPH_DATA = buildGraph(events)
  const { totalH, turnGapEdges } = layoutForest(GRAPH_DATA.roots, { colW: COL_W, rowH: ROW_H, turnGap: ROW_H * 2 })
  const maxDepth = GRAPH_DATA.nodes.reduce((m, n) => n.depth > m ? n.depth : m, 0)
  const W = (maxDepth + 1) * COL_W + 80
  const H = totalH + 40

  // Turn dividers (dashed lines between turn-trees), edges and nodes are kept as markup with a box (a node's reaches past
  // it for overlay badges); cullDiagram (web-js-timeline-cull) puts only those near the view into the page.
  const dividers = [], edges = [], nodesHtml = []
  for (let i = 0; i + 1 < (turnGapEdges || []).length; i++) {
    const y = turnGapEdges[i]
    dividers.push({ x0: -40, y0: y, x1: W, y1: y, html: '<line class="gturndiv" x1="-40" y1="' + y + '" x2="' + W + '" y2="' + y + '" stroke-width="1" stroke-dasharray="6,5"/>' })
  }

  for (const n of GRAPH_DATA.nodes) {
    if (!n.parent || n.isSibling) continue
    const x1 = n.parent.x + NODE_W, y1 = n.parent.y + NODE_H / 2
    const x2 = n.x, y2 = n.y + NODE_H / 2
    const dx = Math.max(30, (x2 - x1) / 2)
    const cls = n.spawnEdge ? 'gedge spawn' : 'gedge'
    edges.push({ x0: Math.min(x1, x2), y0: Math.min(y1, y2), x1: Math.max(x1, x2), y1: Math.max(y1, y2), html: '<path class="' + cls + '" d="M' + x1 + ',' + y1 + ' C' + (x1 + dx) + ',' + y1 + ' ' + (x2 - dx) + ',' + y2 + ' ' + x2 + ',' + y2 + '" data-from="' + escapeHtml(n.parent.nodeId) + '" data-to="' + escapeHtml(n.nodeId) + '" marker-end="url(#arrow)"/>' })
  }
  for (const n of GRAPH_DATA.nodes) {
    if (!n.parallelSiblings || n.parallelSiblings.length === 0) continue
    const lastSib = n.parallelSiblings[n.parallelSiblings.length - 1]
    edges.push({ x0: n.x + 8, y0: n.y + NODE_H, x1: n.x + 8, y1: lastSib.y + NODE_H / 2, html: '<line class="gbracket" x1="' + (n.x + 8) + '" y1="' + (n.y + NODE_H) + '" x2="' + (n.x + 8) + '" y2="' + (lastSib.y + NODE_H / 2) + '" stroke-width="2" stroke-linecap="round"/>' })
  }

  for (const n of GRAPH_DATA.nodes) {
    const c = nodeColor(n)
    const label = nodeLabel(n)
    const summary = pillSummary(n).replace(/\s+/g, ' ').slice(0, 60)
    const shown = fitNodeText(shortToolName(label), 24), shownSummary = fitNodeText(summary, 30) // 200 px nodes
    const filled = !!n.synthetic
                || n.hookType === 'UserPromptSubmit' || n.hookType === 'SessionStart' || n.hookType === 'Stop'
                || n.hookType === 'StopFailure' || n.hookType === 'SessionEnd'
                || n.toolName === 'Task' || n.toolName === 'Agent'
    const fillOp = filled ? 0.95 : 0.18
    const strokeOp = filled ? 1 : 0.5
    const status = n.resultStatus
    const badge = status === 'ok' ? '<circle cx="' + (n.x + NODE_W - 10) + '" cy="' + (n.y + 10) + '" r="4" class="gbadge ok"/>'
                : status === 'error' ? '<circle cx="' + (n.x + NODE_W - 10) + '" cy="' + (n.y + 10) + '" r="4" class="gbadge err"/>'
                : ''
    const title = escapeHtml(label + (summary ? ': ' + summary : ''))
    nodesHtml.push({ x0: n.x, y0: n.y, x1: n.x + NODE_W + 20, y1: n.y + NODE_H, html: '<g class="gnode' + (filled ? ' filled' : '') + '" data-uuid="' + escapeHtml(n.nodeId) + '">'
      + '<title>' + title + '</title>'
      + '<rect x="' + n.x + '" y="' + n.y + '" width="' + NODE_W + '" height="' + NODE_H + '" rx="6" fill="' + c + '" fill-opacity="' + fillOp + '" stroke="' + c + '" stroke-opacity="' + strokeOp + '"/>'
      // The texts sit in a nested svg the size of the node (minus the status dot), which clips them: a long name in a
      // wider font than expected (MCP tools such as Atlassian: searchJiraIssuesUsingJql) can never spill onto the next node.
      + '<svg x="' + n.x + '" y="' + n.y + '" width="' + (NODE_W - 18) + '" height="' + NODE_H + '" class="gt-clip">'
      + '<text x="10" y="14" font-size="11" font-weight="700" class="gt-label" font-family="ui-monospace, Menlo, monospace">' + escapeHtml(shown) + '</text>'
      + (summary ? '<text x="10" y="28" font-size="10" class="gt-sub" font-family="ui-monospace, Menlo, monospace">' + escapeHtml(shownSummary) + '</text>' : '')
      + '</svg>'
      + badge
      + '</g>' })
  }
  DIAGRAM_ITEMS = dividers.concat(edges, nodesHtml)

  return ''
    + '<div class="diagram-toolbar">'
    +   '<button id="diag-zoom-in" title="zoom in">+</button>'
    +   '<span id="diag-zoom-label">100%</span>'
    +   '<button id="diag-zoom-out" title="zoom out">−</button>'
    +   '<button id="diag-zoom-reset" title="reset (100%)">100%</button>'
    +   '<button id="diag-zoom-fit" title="fit all">⤢ fit</button>'
    +   '<button id="cost-toggle" title="cost overlay: off/dim/heat">$ off</button>'
    +   '<span class="meta">' + GRAPH_DATA.nodes.length + ' nodes · ' + GRAPH_DATA.roots.length + ' turns · drag or scroll to pan · pinch or ⌘/Ctrl+scroll to zoom · click for details · right-click for actions</span>'
    + '</div>'
    + '<div class="cost-panel" id="cost-panel"><h4>Session cost</h4><span class="cost-panel-item" style="color:var(--dim)">loading…</span></div>'
    + '<div id="diagram-canvas" class="diagram-canvas canvas-mode" tabindex="0">'
    +   '<svg id="diagram-svg" data-base-w="' + W + '" data-base-h="' + H + '" width="100%" height="100%">'
    +     '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path class="garrow" d="M 0 0 L 10 5 L 0 10 z"/></marker></defs>'
    +     '<g class="zoom" transform="translate(60,60) scale(1)">'
    +       '<g class="cull"></g>'
    +     '</g>'
    +   '</svg>'
    + '</div>'
}
`
