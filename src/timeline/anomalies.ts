/**
 * Anomaly detectors for the timeline canvas.
 *
 * Pure TS exports:
 *   - `detectAnomalies(events, costMap?)` — deterministic, 7 detector types
 *
 * Browser IIFE export:
 *   - `TIMELINE_ANOMALIES_JS` — SVG badge patching, panel, wiring (≤ 500 LOC total)
 *
 * Zero new runtime deps — pure Node + browser string.
 */

import type { TimelineEvent } from './types.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AnomalyType =
  | 'slow_bash'
  | 'error_tool'
  | 'retry_loop'
  | 'deep_subagent'
  | 'silent_failure'
  | 'expensive_tool'
  | 'mega_output'

export interface Anomaly {
  type: AnomalyType
  nodeId: string
  severity: 'error' | 'warn' | 'info'
  message: string
  hint: string
}

// ---------------------------------------------------------------------------
// Legend (one entry per detector type, used by the dashboard's info popover)
// ---------------------------------------------------------------------------

export interface AnomalyLegendEntry {
  type: AnomalyType
  emoji: string
  label: string
  desc: string
  severity: 'error' | 'warn' | 'info'
}

export const ANOMALY_LEGEND: ReadonlyArray<AnomalyLegendEntry> = [
  { type: 'slow_bash',      emoji: '🐢', label: 'Slow bash',      desc: 'A bash command ran longer than the slow threshold.', severity: 'warn' },
  { type: 'error_tool',     emoji: '❌', label: 'Tool error',     desc: 'A tool call returned an error response.', severity: 'error' },
  { type: 'retry_loop',     emoji: '🔁', label: 'Retry loop',     desc: 'The same tool was invoked repeatedly in a short window.', severity: 'warn' },
  { type: 'deep_subagent',  emoji: '🪜', label: 'Deep subagent',  desc: 'Sub-agent spawning nested deeper than expected.', severity: 'warn' },
  { type: 'silent_failure', emoji: '🤐', label: 'Silent failure', desc: 'A tool reported success but its output looks like an error.', severity: 'warn' },
  { type: 'expensive_tool', emoji: '💸', label: 'Expensive tool', desc: 'A single tool call cost more than the expensive threshold.', severity: 'warn' },
  { type: 'mega_output',    emoji: '🐳', label: 'Mega output',    desc: 'A tool returned a very large output payload.', severity: 'info' },
]

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SLOW_BASH_THRESHOLD_MS = 30_000
const MEGA_OUTPUT_THRESHOLD_BYTES = 51_200 // 50 KB
const EXPENSIVE_TOOL_THRESHOLD_USD = 0.10
const RETRY_LOOP_WINDOW_MS = 60_000
const RETRY_LOOP_MIN_COUNT = 3
const RETRY_LOOP_INPUT_PREFIX_LEN = 100
const DEEP_SUBAGENT_THRESHOLD = 3

const SILENT_FAILURE_PHRASES = [
  'ENOENT',
  'EACCES',
  'EPERM',
  'Error:',
  'error:',
  'failed',
  'Failed',
  'not found',
  'permission denied',
  'command not found',
  'No such file',
]

// ---------------------------------------------------------------------------
// Individual detectors (pure functions over a pre-sorted event list)
// ---------------------------------------------------------------------------

function detectSlowBash(events: TimelineEvent[]): Anomaly[] {
  const out: Anomaly[] = []
  for (const e of events) {
    if (e.hookType !== 'PostToolUse') continue
    if (e.toolName !== 'Bash') continue // slow_bash is Bash-specific
    if (!e.toolUseId) continue
    if (typeof e.durationMs !== 'number') continue
    if (e.durationMs > SLOW_BASH_THRESHOLD_MS) {
      out.push({
        type: 'slow_bash',
        nodeId: e.toolUseId,
        severity: 'warn',
        message: `Bash ran for ${(e.durationMs / 1000).toFixed(1)}s (threshold: 30s)`,
        hint: 'Consider adding a timeout or breaking the command into smaller steps.',
      })
    }
  }
  return out
}

function detectErrorTool(events: TimelineEvent[]): Anomaly[] {
  const out: Anomaly[] = []
  for (const e of events) {
    if (e.hookType !== 'PostToolUse') continue
    if (!e.toolUseId) continue
    if (e.isError) {
      out.push({
        type: 'error_tool',
        nodeId: e.toolUseId,
        severity: 'error',
        message: `Tool call returned is_error=true`,
        hint: 'Inspect the tool output for the error message and fix the underlying issue.',
      })
    }
  }
  return out
}

function detectRetryLoop(events: TimelineEvent[]): Anomaly[] {
  const out: Anomaly[] = []
  const preCalls = events.filter(e => e.hookType === 'PreToolUse' && e.toolUseId)

  // Group by (toolName, first 100 chars of toolInput)
  type GroupKey = string
  const groups = new Map<GroupKey, TimelineEvent[]>()
  for (const e of preCalls) {
    const toolName = e.toolName ?? ''
    const inputPrefix = (e.toolInput ?? '').slice(0, RETRY_LOOP_INPUT_PREFIX_LEN)
    const key = `${toolName}\x00${inputPrefix}`
    const arr = groups.get(key)
    if (arr) arr.push(e)
    else groups.set(key, [e])
  }

  for (const group of groups.values()) {
    if (group.length < RETRY_LOOP_MIN_COUNT) continue
    // Sort by timestamp
    const sorted = group.slice().sort((a, b) => a.ts.localeCompare(b.ts))
    // Sliding window: check any consecutive RETRY_LOOP_MIN_COUNT within 60s
    for (let i = 0; i <= sorted.length - RETRY_LOOP_MIN_COUNT; i++) {
      const first = sorted[i]!
      const last = sorted[i + RETRY_LOOP_MIN_COUNT - 1]!
      const diffMs = new Date(last.ts).getTime() - new Date(first.ts).getTime()
      // <= is intentional: events exactly 60s apart are considered within the retry window
      if (diffMs <= RETRY_LOOP_WINDOW_MS) {
        // Report all nodeIds in this window
        for (let j = i; j < i + RETRY_LOOP_MIN_COUNT; j++) {
          const e = sorted[j]!
          out.push({
            type: 'retry_loop',
            nodeId: e.toolUseId!,
            severity: 'warn',
            message: `${e.toolName ?? 'Tool'} called ${RETRY_LOOP_MIN_COUNT}+ times with the same input within 60s`,
            hint: 'Check if the tool is stuck in a loop. Consider caching results or fixing upstream state.',
          })
        }
        break // One report per group
      }
    }
  }
  return out
}

function agentDepth(agentId: string): number {
  // agentId path like: <sessionId>/subagents/<id>/subagents/<id2>/...
  // Count occurrences of '/subagents/' — each adds 1 to depth
  const parts = agentId.split('/subagents/')
  return parts.length - 1
}

function detectDeepSubagent(events: TimelineEvent[]): Anomaly[] {
  const out: Anomaly[] = []
  const seen = new Set<string>()
  for (const e of events) {
    if (!e.agentId || !e.toolUseId) continue
    const depth = agentDepth(e.agentId)
    if (depth > DEEP_SUBAGENT_THRESHOLD && !seen.has(e.toolUseId)) {
      seen.add(e.toolUseId)
      out.push({
        type: 'deep_subagent',
        nodeId: e.toolUseId,
        severity: 'warn',
        message: `Subagent at depth ${depth} (threshold: >${DEEP_SUBAGENT_THRESHOLD})`,
        hint: 'Deep subagent nesting increases cost and latency. Consider flattening the agent hierarchy.',
      })
    }
  }
  return out
}

function detectSilentFailure(events: TimelineEvent[]): Anomaly[] {
  const out: Anomaly[] = []
  for (const e of events) {
    if (e.hookType !== 'PostToolUse') continue
    if (e.toolName !== 'Bash') continue // silent_failure is Bash-specific; Read/Glob routinely output "not found"
    if (!e.toolUseId) continue
    // Only detect silent failure on successful (is_error=false) tool calls
    if (e.isError) continue
    const output = e.toolOutput ?? ''
    if (!output) continue
    let foundPhrase = ''
    for (const phrase of SILENT_FAILURE_PHRASES) {
      if (output.includes(phrase)) { foundPhrase = phrase; break }
    }
    if (foundPhrase) {
      out.push({
        type: 'silent_failure',
        nodeId: e.toolUseId,
        severity: 'warn',
        message: `Tool exited with success (is_error=false) but output contains "${foundPhrase}"`,
        hint: 'This may indicate a silent failure. Check the tool output and exit code carefully.',
      })
    }
  }
  return out
}

function detectExpensiveTool(
  events: TimelineEvent[],
  costMap?: Map<string, { costUSD: number }>,
): Anomaly[] {
  if (!costMap || costMap.size === 0) return []
  const out: Anomaly[] = []
  const seen = new Set<string>()
  for (const e of events) {
    if (!e.toolUseId) continue
    if (seen.has(e.toolUseId)) continue
    const entry = costMap.get(e.toolUseId)
    if (entry && entry.costUSD > EXPENSIVE_TOOL_THRESHOLD_USD) {
      seen.add(e.toolUseId)
      out.push({
        type: 'expensive_tool',
        nodeId: e.toolUseId,
        severity: 'warn',
        message: `Tool attributed cost $${entry.costUSD.toFixed(4)} (threshold: $${EXPENSIVE_TOOL_THRESHOLD_USD.toFixed(2)})`,
        hint: 'Review the tool call to see if output can be reduced or cached to lower cost.',
      })
    }
  }
  return out
}

function detectMegaOutput(events: TimelineEvent[]): Anomaly[] {
  const out: Anomaly[] = []
  for (const e of events) {
    if (e.hookType !== 'PostToolUse') continue
    if (!e.toolUseId) continue
    if (typeof e.toolOutputBytes !== 'number') continue
    if (e.toolOutputBytes > MEGA_OUTPUT_THRESHOLD_BYTES) {
      out.push({
        type: 'mega_output',
        nodeId: e.toolUseId,
        severity: 'info',
        message: `Tool output was ${(e.toolOutputBytes / 1024).toFixed(1)} KB (threshold: 50 KB)`,
        hint: 'Large outputs increase context window usage and cost. Consider summarizing or truncating.',
      })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// detectAnomalies — main export
// ---------------------------------------------------------------------------

/**
 * Run all 7 anomaly detectors against the given event list.
 *
 * @param events   Timeline events (any order — detectors sort internally where needed).
 * @param costMap  Optional map from toolUseId → { costUSD } used by expensive_tool detector.
 * @returns        Flat list of Anomaly objects (may contain multiple per nodeId).
 */
export function detectAnomalies(
  events: TimelineEvent[],
  costMap?: Map<string, { costUSD: number }>,
): Anomaly[] {
  if (!events.length) return []
  return [
    ...detectSlowBash(events),
    ...detectErrorTool(events),
    ...detectRetryLoop(events),
    ...detectDeepSubagent(events),
    ...detectSilentFailure(events),
    ...detectExpensiveTool(events, costMap),
    ...detectMegaOutput(events),
  ]
}

// ---------------------------------------------------------------------------
// Browser IIFE — TIMELINE_ANOMALIES_JS
// ---------------------------------------------------------------------------
// Injected AFTER TIMELINE_COST_JS and BEFORE TIMELINE_CONTROLS_JS so that
// wireAnomalyControls() can call centreNode() defined in TIMELINE_CONTROLS_JS
// and applyAnomalyOverlay() can use diagramIndex() from TIMELINE_CONTROLS_JS.

export const TIMELINE_ANOMALIES_JS = String.raw`
// ---- Anomaly overlay module -----------------------------------------------

let ANOMALY_MAP = new Map() // nodeId (toolUseId) → Anomaly[]

// Nodes and badges the overlay last marked, so a re-apply only undoes those instead of scanning the whole SVG.
let ANOMALY_MARKED = []
function applyAnomalyOverlay() {
  const svg = document.getElementById('diagram-svg')
  if (!svg) return

  for (const el of ANOMALY_MARKED) {
    if (el.classList.contains('anomaly-badge')) el.remove()
    else el.classList.remove('anomaly-error', 'anomaly-warn', 'anomaly-info')
  }
  ANOMALY_MARKED = []

  if (!ANOMALY_MAP || ANOMALY_MAP.size === 0) return
  // diagramIndex (TIMELINE_CONTROLS_JS, same script) maps data-uuid / data-id to the node's <g>, built once per render.
  const idx = diagramIndex(svg)

  for (const [nodeId, anomalies] of ANOMALY_MAP.entries()) {
    if (!anomalies || !anomalies.length) continue
    // toolUseId nodes have data-uuid='tu-<toolUseId>' in the diagram.
    const g = idx.byUuid.get('tu-' + nodeId) || idx.byId.get(nodeId)
    if (!g) continue
    ANOMALY_MARKED.push(g)

    // Apply severity class on the group
    const topSeverity = anomalies[0].severity
    g.classList.add('anomaly-' + topSeverity)

    // Add SVG badge circle with count
    const rect = g.querySelector('rect')
    if (!rect) continue
    const rx = parseFloat(rect.getAttribute('x') || '0')
    const ry = parseFloat(rect.getAttribute('y') || '0')
    const rw = parseFloat(rect.getAttribute('width') || '200')

    const ns = 'http://www.w3.org/2000/svg'
    const badge = document.createElementNS(ns, 'g')
    badge.setAttribute('class', 'anomaly-badge')

    const circle = document.createElementNS(ns, 'circle')
    const cx = rx + rw + 8
    const cy = ry + 6
    circle.setAttribute('cx', String(cx))
    circle.setAttribute('cy', String(cy))
    circle.setAttribute('r', '6')
    circle.setAttribute('fill', topSeverity === 'error' ? '#ef4444' : topSeverity === 'warn' ? '#f97316' : '#60a5fa')
    badge.appendChild(circle)

    if (anomalies.length > 1) {
      const txt = document.createElementNS(ns, 'text')
      txt.setAttribute('x', String(cx))
      txt.setAttribute('y', String(cy + 4))
      txt.setAttribute('text-anchor', 'middle')
      txt.setAttribute('font-size', '8')
      txt.setAttribute('fill', '#fff')
      txt.setAttribute('font-family', 'ui-monospace, Menlo, monospace')
      txt.textContent = String(anomalies.length)
      badge.appendChild(txt)
    }
    g.appendChild(badge)
    ANOMALY_MARKED.push(badge)
  }
}

// The anomalies list: a count per kind (with its hint once, not on every row), then one row per anomaly naming the
// step and when it ran. Long lists show the first ANOMALY_ROWS rows and a button for the rest.
const ANOMALY_ROWS = 200
let ANOMALY_LIST = []
let ANOMALY_SHOWN = ANOMALY_ROWS
function renderAnomalyPanel(anomalies, keepShown) {
  const panel = document.querySelector('.anomaly-panel')
  if (!panel) return
  ANOMALY_LIST = anomalies || []
  if (!keepShown) ANOMALY_SHOWN = ANOMALY_ROWS
  if (!ANOMALY_LIST.length) {
    panel.innerHTML = '<div class="anomaly-panel-item" style="color:var(--dim)">No anomalies detected.</div>'
    return
  }
  const kinds = new Map()
  for (const a of ANOMALY_LIST) {
    const k = kinds.get(a.type) || { type: a.type, severity: a.severity, message: a.message, hint: a.hint, count: 0 }
    k.count++
    kinds.set(a.type, k)
  }
  const byStep = new Map()
  for (const n of ((typeof GRAPH_DATA !== 'undefined' && GRAPH_DATA && GRAPH_DATA.nodes) || [])) {
    if (n.toolUseId) byStep.set(n.toolUseId, n)
    byStep.set(n.nodeId, n)
  }
  const summary = '<div class="anomaly-summary">' + [...kinds.values()].map(k =>
    '<div class="anomaly-kind" title="' + escapeHtml(k.hint || '') + '">'
      + '<span class="anomaly-severity anomaly-sev-' + escapeHtml(k.severity) + '">' + escapeHtml(k.severity) + '</span>'
      + ' <b>' + k.count + '</b> ' + escapeHtml(k.message || k.type)
      + (k.hint ? '<div class="anomaly-hint">' + escapeHtml(k.hint) + '</div>' : '')
      + '</div>').join('') + '</div>'
  const rows = ANOMALY_LIST.slice(0, ANOMALY_SHOWN).map(a => {
    const n = byStep.get(a.nodeId)
    const step = n ? (typeof shortToolName === 'function' ? shortToolName(n.toolName || n.hookType || '') : (n.toolName || n.hookType || '')) : ''
    const what = n ? (summarize(n) || '').replace(/\s+/g, ' ').slice(0, 90) : ''
    return '<div class="anomaly-panel-item" data-node-id="' + escapeHtml(a.nodeId || '') + '">'
      + '<span class="anomaly-dot anomaly-sev-' + escapeHtml(a.severity) + '"></span>'
      + '<span class="anomaly-when">' + escapeHtml(n && n.ts ? fmtDate(n.ts) : '') + '</span>'
      + '<span class="anomaly-step">' + escapeHtml(step || a.type) + '</span>'
      + '<span class="anomaly-what">' + escapeHtml(what || a.message || '') + '</span>'
      + '</div>'
  }).join('')
  const more = ANOMALY_LIST.length > ANOMALY_SHOWN
    ? '<button class="btn-link anomaly-more">Show ' + Math.min(ANOMALY_ROWS, ANOMALY_LIST.length - ANOMALY_SHOWN) + ' more of ' + (ANOMALY_LIST.length - ANOMALY_SHOWN) + '</button>'
    : ''
  panel.innerHTML = summary + '<div class="anomaly-rows">' + rows + '</div>' + more

  panel.querySelectorAll('.anomaly-panel-item[data-node-id]').forEach(el => {
    el.addEventListener('click', () => {
      const nid = el.dataset.nodeId
      if (!nid) return
      if (typeof centreNode === 'function') centreNode('tu-' + nid)
    })
  })
  const btn = panel.querySelector('.anomaly-more')
  if (btn) btn.addEventListener('click', () => { ANOMALY_SHOWN += ANOMALY_ROWS; renderAnomalyPanel(ANOMALY_LIST, true) })
}

function updateAnomalyToggleLabel() {
  const btn = document.getElementById('anomaly-toggle')
  if (!btn) return
  let total = 0
  if (ANOMALY_MAP) for (const arr of ANOMALY_MAP.values()) total += arr.length
  btn.textContent = '⚠ ' + total + ' anomal' + (total === 1 ? 'y' : 'ies')
}

function loadAnomalyData(sessionId) {
  if (!sessionId) return
  fetch('/api/anomalies.json?session=' + encodeURIComponent(sessionId))
    .then(r => r.json())
    .then(data => {
      ANOMALY_MAP = new Map()
      for (const a of (data.anomalies || [])) {
        if (!a.nodeId) continue
        const arr = ANOMALY_MAP.get(a.nodeId) || []
        arr.push(a)
        ANOMALY_MAP.set(a.nodeId, arr)
      }
      applyAnomalyOverlay()
      renderAnomalyPanel(data.anomalies || [])
      updateAnomalyToggleLabel()
    })
    .catch(e => {
      console.warn('[anomaly] failed to load:', e)
      ANOMALY_MAP = new Map()
      applyAnomalyOverlay()
      renderAnomalyPanel([])
      updateAnomalyToggleLabel()
    })
}

function wireAnomalyControls() {
  const btn = document.getElementById('anomaly-toggle')
  const panel = document.querySelector('.anomaly-panel')
  if (btn && panel) {
    btn.addEventListener('click', () => {
      panel.classList.toggle('anomaly-panel-hidden')
    })
  }
  updateAnomalyToggleLabel()
}
`
