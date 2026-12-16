// Settings view (browser JS) and the version line under the sidebar brand. Registers EXTRA_VIEWS.settings.
// In the browser (`serve`): the update check toggle, Check Now, and Update (or the command to run by hand).
// In the desktop app's dashboard (html[data-app]) the app owns updates: the view points to the app's Settings
// window, which the app opens when the page navigates to /__app/settings (only inside the app's own window,
// which marks itself with window.__ST_APP_WINDOW); the app reports a found update with an 'st-app-update' event.
export const SETTINGS_CSS = `
aside .version-line { font-size: 11px; color: var(--dim); margin: -6px 0 12px 46px; display: flex; gap: 6px; align-items: center; }
aside .version-line .badge { cursor: pointer; }
.settings-page { display: grid; gap: 16px; max-width: 760px; }
.settings-card { background: var(--bg-2); border: 1px solid var(--border); border-radius: 10px; padding: 16px 18px; }
.settings-card h3 { margin: 0 0 10px; font-size: 14px; }
.settings-row { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 8px 0; border-top: 1px solid var(--border); }
.settings-row:first-of-type { border-top: 0; }
.settings-row .muted { color: var(--dim); font-size: 12px; }
.settings-card button { background: var(--bg-3); color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit; }
.settings-card button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); font-weight: 600; }
.settings-card button:disabled { opacity: .6; cursor: default; }
.settings-card code.cmd { display: inline-block; padding: 4px 8px; background: var(--bg-3); border: 1px solid var(--border); border-radius: 6px; user-select: all; }
.settings-msg { margin-top: 10px; font-size: 12px; }
.settings-msg.err { color: #ff8a80; }
.settings-card pre { max-height: 220px; overflow: auto; font-size: 11px; background: var(--bg-3); padding: 8px; border-radius: 6px; white-space: pre-wrap; }
`

export const SETTINGS_JS = String.raw`
const ST = { status: null, busy: '', msg: '', err: '', output: '', appLatest: null }
const IS_APP = !!(document.documentElement && document.documentElement.hasAttribute('data-app'))

function stFetchStatus(check) {
  const q = check ? '?check=' + check : ''
  return fetch('/api/update/status.json' + q).then(r => r.json()).then(s => {
    if (s && s.error && !s.current) throw new Error(s.error)
    ST.status = s
    stRenderVersionLine()
    return s
  })
}

function stPost(path, body) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(r => r.json().then(j => ({ ok: r.ok, body: j })))
}

function stLatestKnown() {
  if (IS_APP) return ST.appLatest
  return ST.status && ST.status.available ? ST.status.latest : null
}

function stRenderVersionLine() {
  const v = document.getElementById('st-version')
  const badge = document.getElementById('st-update-badge')
  if (v && ST.status) v.textContent = 'v' + ST.status.current
  if (!badge) return
  const latest = stLatestKnown()
  badge.hidden = !latest
  if (latest) {
    badge.textContent = 'update: v' + latest
    badge.title = 'sessiontrace ' + latest + ' is available. Open Settings to update.'
  }
}

function stOpenAppSettings() {
  if (window.__ST_APP_WINDOW) location.href = '/__app/settings'
}

function stCheckNow() {
  ST.busy = 'check'; ST.msg = ''; ST.err = ''; render()
  stFetchStatus('now').then(s => {
    ST.err = s.error || ''
    ST.msg = s.error ? '' : (s.available ? 'sessiontrace ' + s.latest + ' is available.' : 'You have the latest version.')
  }).catch(e => { ST.err = String(e && e.message || e) })
    .finally(() => { ST.busy = ''; render() })
}

function stToggleCheck(on) {
  ST.err = ''
  stPost('/api/update/settings', { check: !!on }).then(r => {
    if (!r.ok) throw new Error(r.body && r.body.error || 'could not save the setting')
    return stFetchStatus(on ? '1' : '')
  }).catch(e => { ST.err = String(e && e.message || e) }).finally(render)
}

function stInstall() {
  const s = ST.status
  if (!s || !s.latest) return
  ST.busy = 'install'; ST.msg = 'Installing ' + s.latest + ' with npm. This can take a minute…'; ST.err = ''; ST.output = ''; render()
  stPost('/api/update/install', { version: s.latest }).then(r => {
    ST.output = (r.body && r.body.output) || ''
    if (r.ok) {
      ST.msg = 'Updated to ' + s.latest + '. Restart sessiontrace serve (Ctrl+C, then run it again) to use the new version.'
    } else {
      ST.msg = ''
      ST.err = (r.body && r.body.error) || 'The update failed.'
      if (r.body && r.body.command) ST.err += ' Run it in a terminal: ' + r.body.command
    }
  }).catch(e => { ST.msg = ''; ST.err = String(e && e.message || e) })
    .finally(() => { ST.busy = ''; render() })
}

function stWhen(iso) {
  if (!iso) return 'never'
  const d = new Date(iso)
  return isNaN(d) ? 'never' : d.toLocaleString()
}

function stRenderApp() {
  const latest = ST.appLatest
  const open = window.__ST_APP_WINDOW
    ? '<button class="primary" onclick="stOpenAppSettings()">Open Settings</button>'
    : '<span class="muted">Open Settings from the sessiontrace icon in the menu bar.</span>'
  return '<div class="settings-page"><div class="settings-card"><h3>Updates</h3>'
    + '<div class="settings-row"><div><strong>sessiontrace ' + escapeHtml(ST.status ? ST.status.current : '') + '</strong>'
    + '<div class="muted">' + (latest ? escapeHtml(latest) + ' is available.' : 'The Mac app checks for updates and installs them, engine included.') + '</div></div>'
    + open + '</div>'
    + '<div class="settings-row"><div class="muted">Update checks, open at login, connections and data folders are in the app\'s Settings window.</div></div>'
    + '</div></div>'
}

function stRenderCli() {
  const s = ST.status
  if (!s) return '<div class="spinner">Loading…</div>'
  const inst = s.install || {}
  const status = s.available
    ? escapeHtml(s.latest) + ' is available.'
    : (s.latest ? 'Up to date.' : 'Not checked yet.')
  let html = '<div class="settings-page"><div class="settings-card"><h3>Updates</h3>'
  html += '<div class="settings-row"><div><strong>sessiontrace ' + escapeHtml(s.current) + '</strong>'
    + '<div class="muted">' + status + ' Last checked: ' + escapeHtml(stWhen(s.checkedAt)) + '.</div></div>'
    + '<button onclick="stCheckNow()"' + (ST.busy ? ' disabled' : '') + '>' + (ST.busy === 'check' ? 'Checking…' : 'Check Now') + '</button></div>'
  const envOff = s.disabledBy === 'env'
  html += '<div class="settings-row"><label for="st-check"><strong>Check for updates</strong>'
    + '<div class="muted">' + (envOff
      ? 'Turned off by SESSIONTRACE_NO_UPDATE_CHECK.'
      : 'Once a day, while the dashboard is open, ask the npm registry for the latest version number. Nothing about you or your sessions is sent.')
    + '</div></label>'
    + '<input type="checkbox" id="st-check"' + (s.enabled ? ' checked' : '') + (envOff ? ' disabled' : '') + ' onchange="stToggleCheck(this.checked)"></div>'
  if (s.available) {
    if (inst.canUpdate) {
      html += '<div class="settings-row"><div><strong>Update to ' + escapeHtml(s.latest) + '</strong>'
        + '<div class="muted">Runs <code>npm install -g sessiontrace@' + escapeHtml(s.latest) + '</code>. Restart serve afterwards.</div></div>'
        + '<button class="primary" onclick="stInstall()"' + (ST.busy ? ' disabled' : '') + '>' + (ST.busy === 'install' ? 'Updating…' : 'Update') + '</button></div>'
    } else if (inst.command) {
      html += '<div class="settings-row"><div><strong>Update to ' + escapeHtml(s.latest) + '</strong>'
        + '<div class="muted">' + escapeHtml(inst.note || '') + ' Run this in a terminal:</div></div>'
        + '<code class="cmd">' + escapeHtml(inst.command) + '</code></div>'
    }
  }
  if (ST.msg) html += '<div class="settings-msg">' + escapeHtml(ST.msg) + '</div>'
  if (ST.err || s.error) html += '<div class="settings-msg err">' + escapeHtml(ST.err || s.error) + '</div>'
  if (ST.output) html += '<details><summary class="muted">npm output</summary><pre>' + escapeHtml(ST.output) + '</pre></details>'
  html += '</div>'
  html += '<div class="settings-card"><h3>About</h3><div class="settings-row"><div class="muted">'
    + 'Release notes: <a href="https://github.com/aicraft-sdk/sessiontrace/releases" target="_blank" rel="noopener">GitHub releases</a>.'
    + ' Everything else stays on this machine: no account, no telemetry.</div></div></div>'
  return html + '</div>'
}

EXTRA_VIEWS.settings = {
  title: 'Settings',
  readHash() {},
  hash() { return '#/settings' },
  load(isBackground) {
    if (isBackground) return Promise.resolve(false)
    return stFetchStatus(IS_APP ? '' : '1').then(() => true, (e) => { ST.err = String(e && e.message || e); return true })
  },
  render(main, titleEl, metaEl, extra) {
    titleEl.textContent = 'Settings'
    metaEl.textContent = ''
    extra.innerHTML = ''
    main.innerHTML = IS_APP ? stRenderApp() : stRenderCli()
  },
  pollMs() { return 60_000 },
}

window.addEventListener('st-app-update', (ev) => {
  ST.appLatest = ev && ev.detail && ev.detail.latest || null
  stRenderVersionLine()
  if (STATE.view === 'settings') render()
})
document.addEventListener('DOMContentLoaded', () => {
  // The daily check (when on) happens here, once per page load; the server answers from its cache otherwise.
  stFetchStatus(IS_APP ? '' : '1').catch(() => {})
  const badge = document.getElementById('st-update-badge')
  if (badge) badge.addEventListener('click', (e) => {
    e.preventDefault()
    if (STATE.view === 'settings' && IS_APP) { stOpenAppSettings(); return }
    location.hash = '#/settings'
  })
})
`
