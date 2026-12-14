// Work log loading (browser JS, SPEC-0028): fetching, background polling, request ordering and focus
// restore for the view in web-js-worklog.ts. Appended to WORKLOG_JS (one script, hoisted function
// declarations), so it shares WL and the URL builders with the view.
// No backticks or template placeholders in here: this text lives inside a String.raw template.
export const WORKLOG_LOAD_JS = String.raw`
// One in-flight request per URL: concurrent callers share the same promise.
function wlFetchJson(url) {
  if (WL.inflight && WL.inflight.url === url) return WL.inflight.promise
  const promise = fetch(url).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status)
    return r.json()
  })
  const entry = { url: url, promise: promise }
  WL.inflight = entry
  const clear = () => { if (WL.inflight === entry) WL.inflight = null }
  promise.then(clear, clear)
  return promise
}

// The URL without the view parameters (hidden list, unattributed flag): two URLs with the same base are the same page.
function wlBase(url) {
  const s = String(url || '')
  const cuts = [s.indexOf('&hidden='), s.indexOf('&includeUnattributed=')].filter(n => n >= 0)
  return cuts.length ? s.slice(0, Math.min.apply(null, cuts)) : s
}

// A recap that is still being generated (day projects or week rows): the server answers pending until the run is cached,
// and nothing in the change stamp moves when it finishes, so the page keeps polling while any is pending.
function wlRecapPending(d) {
  const pending = x => !!(x && x.recap && x.recap.status === 'pending')
  return (Array.isArray(d.projects) && d.projects.some(pending)) || (Array.isArray(d.days) && d.days.some(pending))
}

// A page that is still being completed: the inline read budget left data out (partial), the background index is not done,
// or a recap is pending.
function wlIncomplete(d) {
  if (!d) return false
  const ix = d.diagnostics && d.diagnostics.indexing
  return d.partial === true || !!(ix && ix.done === false) || wlRecapPending(d)
}

// Background polls compare the cheap change stamp from status.json (stat calls on the server) and skip the
// page fetch while it is unchanged, with two exceptions: anything unknown (no baseline yet, a failed or
// stamp-less status response) counts as changed, and a page that is still incomplete is refetched on every
// poll whatever the stamp says (the stamp can return to an earlier value when the background fill finishes,
// and the page on screen would then stay incomplete for good).
//
// A status.json that keeps failing (or keeps coming back without a stamp) must not turn every
// 5 s poll into a page refetch: the first failure of a kind reloads once, the same kind
// of failure then only reloads again every WL_STATUS_RETRY_MS. A healthy status clears it.
function wlStatusBad(kind) {
  const now = WL.now()
  const last = WL.statusBad
  WL.stamp = null
  if (last && last.kind === kind && now - last.at < WL_STATUS_RETRY_MS) return false
  WL.statusBad = { kind: kind, at: now }
  return true
}

async function wlStampChanged() {
  try {
    const st = await wlFetchJson(WL_STATUS_URL)
    const stamp = st && typeof st.stamp === 'string' ? st.stamp : null
    if (stamp === null) return wlStatusBad('nostamp')
    WL.statusBad = null
    if (stamp === WL.stamp) return false
    WL.stamp = stamp
    return true
  } catch (err) {
    return wlStatusBad('error')
  }
}

// Whether a background poll must refetch the page. A moved URL (midnight rollover, edited hidden list) reloads whatever the stamp says.
async function wlPollDue() {
  if (!WL.data || WL.error || WL.dataUrl !== wlUrl()) return true
  const changed = await wlStampChanged()
  return changed || wlIncomplete(WL.data)
}

// What is on screen, cheaply: the payload (without its per-request timestamp) and every state flag the page draws.
function wlSig() {
  return JSON.stringify([WL.page, WL.dataUrl, WL.error, WL.loading, WL.updating, WL.includeUnattributed, WL.prefNotSaved, WL.hiddenNotSaved, WL.dropped, wlHidden().length, WL.data],
    (k, v) => (k === 'generatedAt' ? undefined : v))
}

// Resolves to false when a background poll left everything as it was (the shell then skips the re-render).
// Every request that really fetches takes a sequence number: a response or an error of a request that
// was superseded meanwhile (fast navigation) is dropped, and WL.loading follows the latest request only.
async function wlLoad(isBackground) {
  if (isBackground && !(await wlPollDue())) return false
  const mine = ++WL.seq
  if (!isBackground) {
    if (!WL.data) { WL.loading = true; render() }
    else if (WL.dataUrl !== wlUrl()) { WL.updating = true; render() } // same page, other parameters: keep it on screen
  }
  try {
    // The URL can move while a request is in flight (midnight rollover, hidden
    // list edited): retry once for the current URL instead of dropping the result.
    let settled = false
    for (let attempt = 0; attempt < 2 && !settled; attempt++) {
      const url = wlUrl()
      const data = await wlFetchJson(url)
      if (mine !== WL.seq) return false
      if (url === wlUrl()) { WL.data = data; WL.dataUrl = url; WL.error = null; settled = true }
    }
    if (!settled && !WL.data) WL.error = 'The work log changed while loading.'
    // The page was fetched now: the next poll takes a fresh stamp baseline instead of trusting an older one.
    if (!isBackground) WL.stamp = null
  } catch (err) {
    if (mine !== WL.seq) return false
    WL.error = 'Could not load the work log: ' + (err && err.message ? err.message : String(err))
    console.error(err)
  } finally {
    if (mine === WL.seq) { WL.loading = false; WL.updating = false }
  }
  return !isBackground || wlSig() !== WL.renderedSig
}

// Navigating to another page or date drops the payload of the old one (it would be shown under the new title).
// Only the view parameters moving (hide, unhide, unattributed) keeps it: it stays on screen while the new one loads.
function wlNavigated() {
  if (WL.dataUrl === wlUrl()) return
  if (WL.dataUrl && wlBase(WL.dataUrl) === wlBase(wlUrl())) return
  WL.data = null; WL.error = null
}

// Re-rendering replaces the controls, so keyboard focus goes back to the control that had it: the id (or data-focus id) of the
// active element is read before the markup is replaced. A navigation can ask for a specific control first (WL.focusId).
function wlFocusedId(containers) {
  const a = typeof document !== 'undefined' ? document.activeElement : null
  if (!a || typeof a.getAttribute !== 'function') return null
  if (!containers.some(c => c && typeof c.contains === 'function' && c.contains(a))) return null
  return a.getAttribute('data-focus') || a.getAttribute('id') || null
}

function wlRestoreFocus(ids, settled) {
  if (typeof document === 'undefined') return
  const tagged = typeof document.querySelectorAll === 'function' ? Array.prototype.slice.call(document.querySelectorAll('[data-focus]')) : []
  for (const id of ids) {
    if (!id) continue
    let el = tagged.find(n => n.getAttribute('data-focus') === id) || null
    if (!el && typeof document.getElementById === 'function') el = document.getElementById(id)
    if (el && typeof el.focus === 'function') {
      el.focus()
      if (id === WL.focusId) WL.focusId = null
      return
    }
  }
  if (settled) WL.focusId = null
}
`
