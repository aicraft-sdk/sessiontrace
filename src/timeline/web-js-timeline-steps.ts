// Stepping through a session's diagram by cost (browser JS): a running-cost strip above the diagram, keyboard
// navigation between steps (j next, k previous) and "jump to the costliest step" (c, or the toolbar button).
// "Steps" are the diagram's nodes in time order; a step's cost is the model call that ran it (COST_MAP, loaded by
// cost-attribution.ts). Calls without a tool have no node, so the strip adds up the steps shown, which can be less
// than the session total in the cost panel. Concatenated after TIMELINE_COST_JS and TIMELINE_CONTROLS_JS (it uses
// GRAPH_DATA, COST_MAP, setHighlight, showDetails, centreNode). No backticks or template placeholders in here: this
// text lives inside a String.raw template, and non-ASCII characters are written as \u escapes.
export const TIMELINE_STEPS_JS = String.raw`
const STEP_STRIP_W = 600
const STEP_STRIP_H = 36
let STEP_CUR = -1
let STEP_SESSION = null

// The diagram's real steps (not the synthetic agent roots) in time order. Equal times keep their diagram order.
function stepList(graph) {
  const nodes = ((graph && graph.nodes) || []).filter(n => !n.synthetic)
  return nodes.map((n, i) => ({ n: n, i: i })).sort((a, b) => {
    const ta = Date.parse(a.n.ts) || 0, tb = Date.parse(b.n.ts) || 0
    return ta - tb || a.i - b.i
  }).map(x => x.n)
}

function stepCostOf(node) {
  const id = node && node.nodeId
  if (!id || id.indexOf('tu-') !== 0) return 0
  const e = COST_MAP.get(id.slice(3))
  return (e && e.costUSD) || 0
}

// { costs: per step, cumulative: running total after each step, total, costliest: index or -1 }.
function stepSeries(steps, costOf) {
  const costs = steps.map(costOf)
  let run = 0, best = -1
  const cumulative = costs.map((c, i) => { run += c; if (c > 0 && (best < 0 || c > costs[best])) best = i; return run })
  return { costs: costs, cumulative: cumulative, total: run, costliest: best }
}

function stepIndexOfCurrent(steps) {
  if (typeof HIGHLIT_UUID !== 'undefined' && HIGHLIT_UUID) {
    const i = steps.findIndex(n => n.nodeId === HIGHLIT_UUID)
    if (i >= 0) return i
  }
  return STEP_CUR
}

function goStep(i) {
  const steps = stepList(GRAPH_DATA)
  if (!steps.length) return
  STEP_CUR = Math.max(0, Math.min(steps.length - 1, i))
  const node = steps[STEP_CUR]
  setHighlight(node.nodeId)
  showDetails(node)
  centreNode(node.nodeId)
  renderStepStrip()
}

function stepBy(delta) {
  const steps = stepList(GRAPH_DATA)
  if (!steps.length) return
  const cur = stepIndexOfCurrent(steps)
  goStep(cur < 0 ? (delta > 0 ? 0 : steps.length - 1) : cur + delta)
}

function jumpToCostliest() {
  const steps = stepList(GRAPH_DATA)
  const s = stepSeries(steps, stepCostOf)
  if (s.costliest >= 0) goStep(s.costliest)
}

function renderStepStrip() {
  const toolbar = document.querySelector('.diagram-toolbar')
  if (!toolbar || !GRAPH_DATA) return
  const steps = stepList(GRAPH_DATA)
  const s = stepSeries(steps, stepCostOf)
  let strip = document.getElementById('step-strip')
  if (s.total <= 0 || steps.length < 2) { if (strip) strip.remove(); updateCostliestButton(s); return }
  if (!strip) {
    strip = document.createElement('div')
    strip.id = 'step-strip'
    strip.className = 'step-strip'
    toolbar.insertAdjacentElement('afterend', strip)
    // A click on the strip goes to the step at that point of the session.
    strip.addEventListener('click', (ev) => {
      const svg = strip.querySelector('svg')
      if (!svg) return
      const r = svg.getBoundingClientRect()
      if (r.width <= 0) return
      goStep(Math.round(((ev.clientX - r.left) / r.width) * (steps.length - 1)))
    })
  }
  const n = steps.length
  const xAt = (i) => (i / (n - 1)) * STEP_STRIP_W
  const yAt = (v) => STEP_STRIP_H - 2 - (v / s.total) * (STEP_STRIP_H - 6)
  const pts = s.cumulative.map((v, i) => xAt(i).toFixed(1) + ',' + yAt(v).toFixed(1)).join(' ')
  const cur = stepIndexOfCurrent(steps)
  const marks = (s.costliest >= 0 ? '<line x1="' + xAt(s.costliest).toFixed(1) + '" x2="' + xAt(s.costliest).toFixed(1) + '" y1="0" y2="' + STEP_STRIP_H + '" stroke="var(--bad)" stroke-width="2" vector-effect="non-scaling-stroke"/>' : '')
    + (cur >= 0 ? '<line x1="' + xAt(cur).toFixed(1) + '" x2="' + xAt(cur).toFixed(1) + '" y1="0" y2="' + STEP_STRIP_H + '" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>' : '')
  const where = cur >= 0 ? 'step ' + (cur + 1) + ' of ' + n + ' \u00b7 ' + fmtCost(s.cumulative[cur]) + ' so far' : n + ' steps'
  const big = s.costliest >= 0 ? ' \u00b7 costliest: step ' + (s.costliest + 1) + ' (' + fmtCost(s.costs[s.costliest]) + ')' : ''
  strip.innerHTML = '<svg viewBox="0 0 ' + STEP_STRIP_W + ' ' + STEP_STRIP_H + '" preserveAspectRatio="none" role="img" aria-label="Running cost of the session">'
    + '<polyline points="0,' + STEP_STRIP_H + ' ' + pts + ' ' + STEP_STRIP_W + ',' + STEP_STRIP_H + '" fill="var(--accent-soft)" stroke="none"/>'
    + '<polyline points="' + pts + '" fill="none" stroke="var(--accent-2)" stroke-width="2" vector-effect="non-scaling-stroke"/>'
    + marks + '</svg>'
    + '<div class="step-strip-label"><b>Running cost</b> ' + fmtCost(s.total) + ' over the steps shown \u00b7 ' + escapeHtml(where) + escapeHtml(big)
    + ' <span class="step-keys"><kbd>j</kbd>/<kbd>k</kbd> step \u00b7 <kbd>c</kbd> costliest</span></div>'
  updateCostliestButton(s)
}

function updateCostliestButton(s) {
  const btn = document.getElementById('step-costliest')
  if (!btn) return
  btn.disabled = !(s && s.costliest >= 0)
  btn.title = btn.disabled ? 'No per-step cost for this session' : 'Jump to the costliest step (c)'
}

function wireStepControls() {
  const sid = (typeof STATE !== 'undefined' && STATE && STATE.selectedSession) || ''
  if (sid !== STEP_SESSION) { STEP_SESSION = sid; STEP_CUR = -1 }
  const toolbar = document.querySelector('.diagram-toolbar')
  if (toolbar && !document.getElementById('step-costliest')) {
    const btn = document.createElement('button')
    btn.id = 'step-costliest'
    btn.textContent = '\u2191$ costliest'
    btn.disabled = true
    btn.addEventListener('click', jumpToCostliest)
    toolbar.appendChild(btn)
  }
  if (!window.__stepKeysWired) {
    window.__stepKeysWired = true
    document.addEventListener('keydown', (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return
      if (ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA' || ev.target.isContentEditable)) return
      if (!document.getElementById('diagram-svg') || !GRAPH_DATA) return
      if (ev.key === 'j') { ev.preventDefault(); stepBy(+1) }
      else if (ev.key === 'k') { ev.preventDefault(); stepBy(-1) }
      else if (ev.key === 'c') { ev.preventDefault(); jumpToCostliest() }
    })
  }
}
`
