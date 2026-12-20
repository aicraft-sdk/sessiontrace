/**
 * Cost attribution helpers for the timeline canvas.
 *
 * Heuristic: For each PostToolUse event that carries token counts, attribute
 * those tokens (and the resulting $ cost) to the immediately-preceding
 * PreToolUse in the same session. If no preceding PreToolUse exists, the cost
 * falls to a synthetic "session-root" bucket.
 *
 * This is a documented approximation — token counts are per-assistant-turn,
 * not per-tool-call. The heuristic distributes each turn's cost to the tool
 * that immediately preceded the model response, which is the closest proxy
 * available from the hook stream.
 *
 * Pure Node-testable exports: `attributeCosts`, `buildCostSummary`, `FALLBACK_PRICING`
 * Browser IIFE export: `TIMELINE_COST_JS`
 */

import type { TimelineEvent } from './types.js'
import type { ModelCosts } from '../models.js'

// Re-export FALLBACK_PRICING so tests can import it from this module.
export { FALLBACK_PRICING } from '../models.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CostEntry = {
  /** The toolUseId this cost was attributed to (or 'session-root' for unanchored). */
  toolUseId: string
  costUSD: number
  tokensIn: number
  tokensOut: number
  cacheRead: number
  cacheWrite: number
  /** Model string extracted from the event (may be empty/unknown). */
  model: string
}

/** Map from toolUseId → CostEntry. */
export type NodeCostMap = Map<string, CostEntry>

// ---------------------------------------------------------------------------
// Cost computation
// ---------------------------------------------------------------------------

/**
 * Compute per-token USD cost using FALLBACK_PRICING (or pricingMap arg).
 * Uses 'claude-sonnet-4-6' as the default model if the event model is
 * unknown or absent.
 */
function computeCost(
  tokensIn: number,
  tokensOut: number,
  cacheRead: number,
  cacheWrite: number,
  model: string,
  pricingMap: Record<string, ModelCosts>,
): number {
  // Resolve model: strip provider prefix, pin suffix, date suffix
  const canonical = model
    .replace(/@.*$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/^[^/]+\//, '')

  let pricing: ModelCosts | undefined = pricingMap[canonical]
  if (!pricing) {
    // Prefix match
    for (const [key, v] of Object.entries(pricingMap)) {
      if (canonical.startsWith(key)) { pricing = v; break }
    }
  }
  // Default to sonnet pricing
  if (!pricing) pricing = pricingMap['claude-sonnet-4-6']
  if (!pricing) return 0

  return (
    tokensIn    * pricing.inputCostPerToken +
    tokensOut   * pricing.outputCostPerToken +
    cacheRead   * pricing.cacheReadCostPerToken +
    cacheWrite  * pricing.cacheWriteCostPerToken
  )
}

// ---------------------------------------------------------------------------
// attributeCosts — pure Node helper
// ---------------------------------------------------------------------------

/**
 * Iterate events in timestamp order and attribute token costs to the
 * immediately-preceding PreToolUse event in the same session.
 *
 * Token source: PostToolUse events whose `tokens` field is populated.
 * If tokens appear on a Stop or other event type, they are also captured
 * (attribution still goes to the most-recently-seen PreToolUse).
 *
 * @param events   Raw timeline events (may be from any source).
 * @param pricingMap  Record<modelName, ModelCosts>; use FALLBACK_PRICING in tests.
 * @returns NodeCostMap keyed by toolUseId.
 */
export function attributeCosts(
  events: (TimelineEvent & { model?: string })[],
  pricingMap: Record<string, ModelCosts>,
): NodeCostMap {
  const costMap: NodeCostMap = new Map()
  if (!events.length) return costMap

  // Sort events chronologically
  const sorted = events.slice().sort((a, b) => (a.ts || '').localeCompare(b.ts || ''))

  // Last-seen PreToolUse toolUseId per session
  const lastPreBySession = new Map<string, { toolUseId: string; model: string }>()

  for (const ev of sorted) {
    const sid = ev.sessionId || ''

    if (ev.hookType === 'PreToolUse' && ev.toolUseId) {
      const model = (ev as { model?: string }).model || ''
      lastPreBySession.set(sid, { toolUseId: ev.toolUseId, model })
      // Initialize entry with zero cost so we can later use it
      if (!costMap.has(ev.toolUseId)) {
        costMap.set(ev.toolUseId, {
          toolUseId: ev.toolUseId,
          costUSD: 0,
          tokensIn: 0,
          tokensOut: 0,
          cacheRead: 0,
          cacheWrite: 0,
          model,
        })
      }
    }

    // Capture tokens from PostToolUse or any event carrying a tokens field
    const tokens = ev.tokens
    if (!tokens) continue
    const ti = tokens.input ?? 0
    const to = tokens.output ?? 0
    const cr = tokens.cacheRead ?? 0
    const cw = tokens.cacheWrite ?? 0
    if (ti === 0 && to === 0 && cr === 0 && cw === 0) continue

    // Determine attribution target
    const last = lastPreBySession.get(sid)
    const targetId = last ? last.toolUseId : 'session-root'
    const model = (ev as { model?: string }).model || last?.model || ''

    const cost = computeCost(ti, to, cr, cw, model, pricingMap)

    const existing = costMap.get(targetId)
    if (existing) {
      existing.costUSD   += cost
      existing.tokensIn  += ti
      existing.tokensOut += to
      existing.cacheRead += cr
      existing.cacheWrite += cw
      if (!existing.model && model) existing.model = model
    } else {
      costMap.set(targetId, {
        toolUseId: targetId,
        costUSD: cost,
        tokensIn: ti,
        tokensOut: to,
        cacheRead: cr,
        cacheWrite: cw,
        model,
      })
    }
  }

  return costMap
}

// ---------------------------------------------------------------------------
// buildCostSummary — pure Node helper
// ---------------------------------------------------------------------------

/**
 * Return the top-N costliest entries from a NodeCostMap, sorted descending.
 */
export function buildCostSummary(costMap: NodeCostMap, topN = 10): CostEntry[] {
  const entries = Array.from(costMap.values())
  entries.sort((a, b) => b.costUSD - a.costUSD)
  return entries.slice(0, topN)
}

// ---------------------------------------------------------------------------
// Browser IIFE — TIMELINE_COST_JS
// ---------------------------------------------------------------------------
// This string is concatenated into the single <script> block emitted by
// web-js.ts BEFORE TIMELINE_CONTROLS_JS so toolbar/controls JS can call
// getCostOverlayMode() and centreNode() from here.

export const TIMELINE_COST_JS = String.raw`
// ---- Cost overlay module --------------------------------------------------
// Shared with controls via flat global scope (both concatenated in one <script>).

let COST_OVERLAY_MODE = 'off' // 'off' | 'dim' | 'heat'
let COST_MAP = new Map()      // toolUseId → { costUSD, tokensIn, tokensOut, cacheRead, cacheWrite }
let COST_MAX_USD = 0

function getCostOverlayMode() { return COST_OVERLAY_MODE }

// Switching the overlay keeps the session's cost data: it is loaded per session (loadCostData), and clearing it here
// left dim/heat with nothing to show and the panel saying "No cost data" until the next reload.
function setCostOverlayMode(mode) {
  COST_OVERLAY_MODE = mode
  applyCostOverlay()
  updateCostToggleLabel()
}

// No cost data for this session (its load failed): an empty map and the panel's empty state.
function clearCostData() {
  COST_MAP = new Map()
  COST_MAX_USD = 0
  renderCostPanel([])
}

function cycleCostMode() {
  const modes = ['off', 'dim', 'heat']
  const next = modes[(modes.indexOf(COST_OVERLAY_MODE) + 1) % modes.length]
  setCostOverlayMode(next)
  updateCostToggleLabel()
}

function updateCostToggleLabel() {
  const btn = document.getElementById('cost-toggle')
  if (btn) btn.textContent = '$ ' + COST_OVERLAY_MODE
}

function loadCostData(sessionId) {
  if (!sessionId) return
  fetch('/api/cost.json?session=' + encodeURIComponent(sessionId))
    .then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    })
    .then(data => {
      COST_MAP = new Map()
      COST_MAX_USD = 0
      for (const item of (data.nodes || [])) {
        COST_MAP.set(item.toolUseId, item)
        if (item.costUSD > COST_MAX_USD) COST_MAX_USD = item.costUSD
      }
      applyCostOverlay()
      renderCostPanel(data)
      if (typeof renderStepStrip === 'function') renderStepStrip()
    })
    .catch((e) => {
      console.warn('[cost] failed to load cost data:', e)
      clearCostData()
      setCostOverlayMode('off')
    })
}

function applyCostOverlay() {
  const svg = document.getElementById('diagram-svg')
  if (!svg) return
  const mode = COST_OVERLAY_MODE

  // Remove all existing cost dim/heat state first
  for (const g of svg.querySelectorAll('g.gnode')) {
    g.classList.remove('cost-hot', 'cost-dim')
    // Remove any existing cost pill
    const existing = g.querySelector('.cost-pill')
    if (existing) existing.remove()
    g.style.opacity = ''
    g.style.filter = ''
  }

  if (mode === 'off') return

  for (const g of svg.querySelectorAll('g.gnode')) {
    const uuid = g.dataset.uuid
    if (!uuid) continue
    // Look up by toolUseId prefix. GRAPH_DATA nodes use 'tu-<toolUseId>'
    const toolUseId = uuid.startsWith('tu-') ? uuid.slice(3) : null
    const entry = toolUseId ? COST_MAP.get(toolUseId) : null

    if (mode === 'dim') {
      const fraction = (entry && COST_MAX_USD > 0) ? entry.costUSD / COST_MAX_USD : 0
      const opacity = 0.2 + 0.8 * fraction
      g.style.opacity = opacity.toFixed(3)
    } else if (mode === 'heat') {
      if (entry && entry.costUSD > 0) {
        g.classList.add('cost-hot')
        const pill = document.createElementNS('http://www.w3.org/2000/svg', 'text')
        pill.setAttribute('class', 'cost-pill')
        // Position after the status badge (top-right area of the node)
        const rect = g.querySelector('rect')
        if (rect) {
          const rx = parseFloat(rect.getAttribute('x') || '0')
          const ry = parseFloat(rect.getAttribute('y') || '0')
          pill.setAttribute('x', String(rx + 206))
          pill.setAttribute('y', String(ry + 14))
          pill.setAttribute('font-size', '9')
          pill.setAttribute('fill', '#f5d05b')
          pill.setAttribute('font-family', 'ui-monospace, Menlo, monospace')
          pill.textContent = fmtCost(entry.costUSD)
          g.appendChild(pill)
        }
      }
    }
  }
}

// Re-apply the cost overlay (inline opacity or pills) to the current diagram.
function restoreCostOverlay() {
  if (COST_OVERLAY_MODE !== 'off') applyCostOverlay()
}

// Render the Top-10 costliest panel in the sidebar with diagnostic
// fallbacks. Accepts either a /api/cost.json payload object (with
// reason/hooksInstalled/modelName/top10/nodes fields) or a bare
// top10 array — the latter for backwards-compatibility with callers
// that pass a list directly.
function renderCostPanel(input) {
  let panel = document.getElementById('cost-panel')
  if (!panel) return
  // Normalize: accept payload object OR raw top10 array.
  const d = Array.isArray(input) ? { top10: input, reason: 'ok' } : (input || { top10: [], reason: 'ok' })
  const top10 = d.top10 || []
  // Diagnostic branches — when the server tells us why no cost data is
  // available, render an actionable explanation instead of a blank panel.
  if (d.reason === 'no-events') {
    const cta = d.hooksInstalled === false
      ? '<div class="cost-panel-item" style="color:var(--accent)">Install hooks: run <code>sessiontrace init-hooks</code> to capture this session.</div>'
      : '<div class="cost-panel-item" style="color:var(--dim)">No events recorded yet.</div>'
    panel.innerHTML = '<div class="cost-panel-item" style="color:var(--dim)">No events for this session.</div>' + cta
    return
  }
  if (d.reason === 'no-token-data') {
    panel.innerHTML = '<div class="cost-panel-item" style="color:var(--dim)">No per-step cost: this session has no transcript with token usage, and its hook events carry none.</div>'
      + '<div class="cost-panel-item" style="color:var(--dim)">The Token Tracker tab still shows what the session cost overall.</div>'
    return
  }
  if (d.reason === 'unknown-model') {
    const m = d.modelName ? escapeHtml(d.modelName) : 'unknown'
    panel.innerHTML = '<div class="cost-panel-item" style="color:var(--warn)">Unknown model: <code>' + m + '</code></div>'
      + '<div class="cost-panel-item" style="color:var(--dim)">Add a <code>sessiontrace model-alias</code> entry to map this model to a priced one.</div>'
    return
  }
  if (!top10.length) {
    panel.innerHTML = '<div class="cost-panel-item" style="color:var(--dim)">No cost data for this session.</div>'
    return
  }
  // The session total heads the list, so the steps can be read against what the Token Tracker shows for the session.
  const total = typeof d.totalUSD === 'number' && d.totalUSD > 0
    ? '<div class="cost-panel-item cost-panel-total" title="' + escapeHtml(d.source === 'transcript'
        ? 'From the transcript, priced like the Token Tracker. Each step is charged the model call that ran it; replies without a tool are listed together.'
        : 'From token counts the hooks recorded.') + '"><span class="lbl">Session total</span><span class="cost">' + fmtCost(d.totalUSD) + '</span></div>'
    : ''
  panel.innerHTML = total + top10.map((item, i) => {
    const raw = item.toolUseId === 'session-root' ? 'Replies (no tool)' : (item.toolName || item.hookType || item.toolUseId || '?')
    const label = typeof shortToolName === 'function' ? shortToolName(raw) : raw
    const costStr = fmtCost(item.costUSD)
    const tip = 'in:' + (item.tokensIn || 0) + ' out:' + (item.tokensOut || 0) + ' cache:' + (item.cacheRead || 0)
    return '<div class="cost-panel-item" data-uuid="' + escapeHtml(item.toolUseId || '') + '" title="' + escapeHtml(tip) + '">'
      + '<span class="rank">' + (i + 1) + '</span>'
      + '<span class="lbl">' + escapeHtml(label) + '</span>'
      + '<span class="cost">' + costStr + '</span>'
      + '</div>'
  }).join('')

  panel.querySelectorAll('.cost-panel-item[data-uuid]').forEach(el => {
    el.addEventListener('click', () => {
      const uuid = el.dataset.uuid
      if (!uuid) return
      // centreNode is defined in controls (shared scope). Use typeof guard.
      if (typeof centreNode === 'function') centreNode('tu-' + uuid)
    })
  })
}

// Tooltip augmentation: call from showDetails or mouseenter to show cost.
function getCostTooltip(toolUseId) {
  const entry = toolUseId ? COST_MAP.get(toolUseId) : null
  if (!entry || entry.costUSD === 0) return ''
  return 'in:' + entry.tokensIn + ' out:' + entry.tokensOut
    + ' cache_read:' + entry.cacheRead
    + ' ' + fmtCost(entry.costUSD)
}

function wireCostControls() {
  const btn = document.getElementById('cost-toggle')
  if (btn) {
    btn.addEventListener('click', cycleCostMode)
    updateCostToggleLabel()
  }

  if (typeof wireStepControls === 'function') wireStepControls()
  // Load cost data whenever session changes
  const sid = (typeof STATE !== 'undefined' && STATE && STATE.selectedSession) || ''
  if (sid) loadCostData(sid)
}
`
