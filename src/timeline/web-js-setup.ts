// Setup page browser JS — returned as a string and embedded in the
// main <script> block. No bundler, no framework. Plain ES5-compatible JS.
export function webJsSetup(): string {
  return String.raw`
// ── Setup page ──────────────────────────────────────────────────────────

var SETUP_SCOPE = { claude: 'user', cursor: 'user' }
var SETUP_STATUS = { claude: null, cursor: null }

function renderSetupPage() {
  return '<div class="setup-page">'
    + renderProviderCard('claude')
    + renderProviderCard('cursor')
    + '</div>'
}

function renderProviderCard(provider) {
  var scope = SETUP_SCOPE[provider] || 'user'
  var status = SETUP_STATUS[provider]
  var pill = status
    ? (status.installed
        ? '<span class="status-pill status-pill-installed">&#10003; Installed</span>'
        : '<span class="status-pill status-pill-missing">Not installed</span>')
    : '<span class="status-pill">Checking…</span>'
  var pathLine = status && status.settingsPath
    ? '<div class="setup-card-path"><code>' + escHtml(status.settingsPath) + '</code></div>'
    : ''
  var cursorNote = provider === 'cursor'
    ? '<div class="setup-card-note">After installing, restart any open Cursor windows so the new hooks load.</div>'
    : ''
  var title = provider === 'claude' ? 'Claude Code' : 'Cursor'
  return '<div class="setup-card" id="setup-card-' + provider + '">'
    + '<div class="setup-card-header"><span class="setup-card-title">' + escHtml(title) + '</span>' + pill + '</div>'
    + '<div class="setup-card-scope">'
    + '<label><input type="radio" name="scope-' + provider + '" value="user"' + (scope === 'user' ? ' checked' : '') + ' onchange="onSetupScopeChange(\'' + provider + '\',\'user\')"> User</label>'
    + ' <label><input type="radio" name="scope-' + provider + '" value="project"' + (scope === 'project' ? ' checked' : '') + ' onchange="onSetupScopeChange(\'' + provider + '\',\'project\')"> Project</label>'
    + '</div>'
    + pathLine
    + '<div class="setup-card-actions">'
    + '<button onclick="doInstallHook(\'' + provider + '\')" class="btn-install">Install</button>'
    + '<button onclick="doUninstallHook(\'' + provider + '\')" class="btn-uninstall">Uninstall</button>'
    + '</div>'
    + cursorNote
    + '</div>'
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

function onSetupScopeChange(provider, scope) {
  SETUP_SCOPE[provider] = scope
  SETUP_STATUS[provider] = null
  fetchSetupStatus(provider)
}

function fetchSetupStatus(provider) {
  var scope = SETUP_SCOPE[provider] || 'user'
  fetch('/api/hooks/status?provider=' + encodeURIComponent(provider) + '&scope=' + encodeURIComponent(scope))
    .then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    })
    .then(function(data) {
      SETUP_STATUS[provider] = data
      refreshSetupCard(provider)
    })
    .catch(function(err) {
      SETUP_STATUS[provider] = { installed: false, events: [], settingsPath: '', error: String(err) }
      refreshSetupCard(provider)
    })
}

function refreshSetupCard(provider) {
  var card = document.getElementById('setup-card-' + provider)
  if (card) {
    var tmp = document.createElement('div')
    tmp.innerHTML = renderProviderCard(provider)
    var newCard = tmp.firstChild
    if (newCard) card.parentNode.replaceChild(newCard, card)
  }
}

function doInstallHook(provider) {
  var scope = SETUP_SCOPE[provider] || 'user'
  fetch('/api/hooks/install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Tokentracker-Confirm': '1' },
    body: JSON.stringify({ provider: provider, scope: scope })
  })
    .then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    })
    .then(function() { fetchSetupStatus(provider) })
    .catch(function(err) { alert('Install failed: ' + err) })
}

function doUninstallHook(provider) {
  var scope = SETUP_SCOPE[provider] || 'user'
  fetch('/api/hooks/uninstall', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Tokentracker-Confirm': '1' },
    body: JSON.stringify({ provider: provider, scope: scope })
  })
    .then(function(r) {
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return r.json()
    })
    .then(function() { fetchSetupStatus(provider) })
    .catch(function(err) { alert('Uninstall failed: ' + err) })
}

function initSetupPage() {
  fetchSetupStatus('claude')
  fetchSetupStatus('cursor')
}
`
}

export const SETUP_JS = webJsSetup()
