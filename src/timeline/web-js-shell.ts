// Shell-level browser helpers extracted verbatim from web-js.ts to keep that
// file under the 500-LOC cap: top progress bar, loading overlay, anomaly
// legend popover, validate drift badge and the parse-progress SSE stream.
// Concatenated into the single <script> block right after TRACKER_JS.
export const SHELL_JS = String.raw`
function renderProgressBar() {
  // Top-of-page slim parse-progress-bar element. Width tracks STATE.parsePercent
  // (fed by the /api/parse-progress SSE stream); host = body so it isn't
  // wiped when the main content innerHTML is rewritten.
  let bar = document.getElementById('parse-progress-bar')
  if (STATE.parsePercent === null || STATE.parsePercent === undefined) {
    if (bar) bar.remove()
    return
  }
  if (!bar) {
    bar = document.createElement('div')
    bar.id = 'parse-progress-bar'
    bar.className = 'parse-progress-bar'
    document.body.appendChild(bar)
  }
  bar.style.width = (STATE.parsePercent || 0) + '%'
}

function renderLoadingOverlay() {
  let overlay = document.getElementById('loading-overlay')
  if (!STATE.loading) {
    if (overlay) overlay.remove()
    return
  }
  if (!overlay) {
    overlay = document.createElement('div')
    overlay.id = 'loading-overlay'
    overlay.className = 'loading-overlay'
    overlay.innerHTML = '<div class="spinner"></div><div class="loading-msg"></div>'
    // Inside <main>, so the sidebar stays usable while the page loads.
    ;(document.querySelector('main') || document.body).appendChild(overlay)
  }
  const msg = overlay.querySelector('.loading-msg')
  if (msg) msg.textContent = STATE.loadingMsg || 'Loading…'
}

// Anomaly legend popover (Phase B Change C). Toggles a small floating
// panel anchored next to the ⓘ info button; the 7 detector entries are
// rendered server-side from anomalies.ts ANOMALY_LEGEND, but the dashboard
// keeps the labels in sync by hard-coding the same set here so the
// popover can render without an extra fetch.
const ANOMALY_LEGEND_BROWSER = [
  { emoji: '🐢', label: 'Slow bash',      desc: 'A bash command ran longer than the slow threshold.', severity: 'warn' },
  { emoji: '❌', label: 'Tool error',     desc: 'A tool call returned an error response.', severity: 'error' },
  { emoji: '🔁', label: 'Retry loop',     desc: 'The same tool was invoked repeatedly in a short window.', severity: 'warn' },
  { emoji: '🪜', label: 'Deep subagent',  desc: 'Sub-agent spawning nested deeper than expected.', severity: 'warn' },
  { emoji: '🤐', label: 'Silent failure', desc: 'A tool reported success but its output looks like an error.', severity: 'warn' },
  { emoji: '💸', label: 'Expensive tool', desc: 'A single tool call cost more than the expensive threshold.', severity: 'warn' },
  { emoji: '🐳', label: 'Mega output',    desc: 'A tool returned a very large output payload.', severity: 'info' },
]
function toggleAnomalyLegend(anchor) {
  const existing = document.getElementById('anomaly-legend-popover')
  if (existing) { existing.remove(); return }
  const pop = document.createElement('div')
  pop.id = 'anomaly-legend-popover'
  pop.className = 'anomaly-legend-popover'
  pop.innerHTML = '<div style="font-weight:600;margin-bottom:6px">Anomaly types</div>'
    + ANOMALY_LEGEND_BROWSER.map(e =>
      '<div class="legend-row">'
      + '<span class="legend-emoji">' + e.emoji + '</span>'
      + '<span class="legend-text"><span class="legend-label">' + escapeHtml(e.label)
      + '</span> <span class="legend-desc">— ' + escapeHtml(e.desc) + '</span></span>'
      + '</div>'
    ).join('')
  // Anchor the popover below the info button.
  const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: 12, bottom: 60 }
  pop.style.top = (window.scrollY + r.bottom + 4) + 'px'
  pop.style.left = (window.scrollX + r.left - 200) + 'px'
  document.body.appendChild(pop)
  // Close on outside click.
  setTimeout(() => {
    document.addEventListener('click', function close(ev) {
      if (!pop.contains(ev.target) && ev.target !== anchor) {
        pop.remove()
        document.removeEventListener('click', close)
      }
    })
  }, 0)
}

// Validate drift badge (Phase B): polls /api/validate periodically,
// renders ✓ / drift count / "? provider unavailable" so the user sees
// at a glance whether the daily-cache values match the live re-parse.
function fetchAndRenderValidateBadge() {
  const badge = document.getElementById('validate-badge')
  if (!badge) return
  fetch('/api/validate?provider=' + encodeURIComponent(STATE.provider))
    .then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    })
    .then(data => {
      if (data.providerUnavailable) {
        badge.textContent = '? provider unavailable'
        badge.className = 'badge'
        badge.title = data.message || 'Provider returned no data'
        return
      }
      if (data.ok) {
        badge.textContent = '✓ in sync'
        badge.className = 'badge accent'
        badge.title = 'Daily cache matches the live re-parse (last validated ' + (data.lastValidatedAt || '') + ')'
      } else {
        const n = (data.diffs || []).length
        badge.textContent = '⚠ ' + n + ' drift'
        badge.className = 'badge'
        badge.title = 'Daily cache and live re-parse disagree on ' + n + ' bucket(s)'
      }
    })
    .catch(err => {
      badge.textContent = '? validate'
      badge.className = 'badge'
      badge.title = String(err && err.message ? err.message : err)
    })
}

let _parseEs = null
function openParseProgressStream() {
  if (_parseEs) return  // already open
  try {
    _parseEs = new EventSource('/api/parse-progress')
  } catch (err) {
    console.warn('parse-progress SSE open error', err)
    _parseEs = null
    return
  }
  _parseEs.onmessage = function (msg) {
    let pd = null
    try { pd = JSON.parse(msg.data) }
    catch (err) { console.warn('parse-progress SSE parse error', err); return }
    // Server signals "no parse running" via cached:true; nothing to render.
    if (pd && pd.cached) {
      STATE.parsePercent = null
      if (_parseEs) { _parseEs.close(); _parseEs = null }
      render()
      return
    }
    STATE.parsePercent = pd.percent
    if (typeof pd.percent === 'number' && pd.percent >= 100) {
      _parseEs.close(); _parseEs = null
    }
    // Cheap top-bar repaint while loading is showing.
    if (STATE.loading) render()
  }
  _parseEs.onerror = function () {
    if (_parseEs) { _parseEs.close(); _parseEs = null }
  }
}
`
