// The app's own pages (welcome, settings). Plain JS, no bundler; talks to the app through Tauri's
// invoke, which only these bundled pages are allowed to use.
'use strict'

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args)
const $ = (id) => document.getElementById(id)
const page = document.body.dataset.page

function el(tag, attrs, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') node.className = v
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children) if (c != null) node.append(c)
  return node
}

function showError(message) {
  const box = $('error')
  if (!box) return
  box.textContent = message || ''
  box.hidden = !message
}

let state = null

function toolCard(tool) {
  const pill = tool.connected
    ? el('span', { class: 'pill ok' }, 'Connected')
    : tool.detected ? el('span', { class: 'pill' }, 'Not connected') : el('span', { class: 'pill dim' }, 'Not found')
  const where = tool.detected
    ? el('div', { class: 'muted small' }, 'Found at ', el('code', {}, tool.foundAt))
    : el('div', { class: 'muted small' }, `${tool.name} was not found on this Mac. You can still connect it if you install it later.`)
  const file = tool.settingsPath ? el('div', { class: 'muted small' }, 'Hooks file: ', el('code', {}, tool.settingsPath)) : null
  const note = tool.id === 'cursor' && tool.connected ? el('div', { class: 'small' }, 'Restart Cursor so it loads the hooks.') : null
  const button = el('button', {
    class: tool.connected ? '' : 'primary',
    disabled: !tool.connected && state.translocated,
    onclick: async (ev) => {
      const b = ev.currentTarget
      b.disabled = true
      b.textContent = tool.connected ? 'Disconnecting…' : 'Connecting…'
      showError('')
      try {
        state = await invoke(tool.connected ? 'disconnect' : 'connect', { tool: tool.id })
      } catch (e) {
        showError(String(e) || `Could not ${tool.connected ? 'disconnect' : 'connect'} ${tool.name}.`)
      }
      render()
    },
  }, tool.connected ? 'Disconnect' : 'Connect')
  return el('div', { class: 'tool' },
    el('div', { class: 'tool-head' }, el('strong', {}, tool.name), pill),
    where, file, note,
    el('div', { class: 'tool-actions' }, button))
}

function render() {
  if (!state) return
  $('translocated').hidden = !state.translocated
  $('engine-problem').hidden = !state.engineProblem
  $('engine-problem-text').textContent = state.engineProblem ? `(${state.engineProblem})` : ''
  const tools = $('tools')
  tools.replaceChildren(...state.tools.map(toolCard))
  $('check-updates').checked = state.checkUpdates
  $('updates-row').hidden = !state.updatesSupported
  if ($('updates-row-wrap')) $('updates-row-wrap').hidden = !state.updatesSupported
  if (page === 'settings') {
    $('open-at-login').checked = state.openAtLogin
    $('check-now-row').hidden = !state.updatesSupported
    $('no-updater').hidden = state.updatesSupported
    $('current-version').textContent = state.version
    renderUpdate(state.latestVersion)
    $('dashboard-url').textContent = state.dashboardUrl
    $('data-folder').textContent = state.dataFolder
    if ($('data-folder-uninstall')) $('data-folder-uninstall').textContent = state.dataFolder
    $('version').textContent = state.version
  }
}

async function load() {
  try {
    state = await invoke('get_state')
    render()
  } catch (e) {
    showError(String(e))
  }
}

function on(id, fn) {
  const node = $(id)
  if (node) node.addEventListener(node.type === 'checkbox' ? 'change' : 'click', fn)
}

const run = (cmd, args) => () => invoke(cmd, args).catch((e) => showError(String(e)))

on('continue', run('finish_onboarding'))
on('open-dashboard', run('open_dashboard'))
on('open-browser', run('open_in_browser'))
on('open-data', run('open_data_folder'))
on('open-logs', run('open_logs_folder'))
on('open-at-login', async (ev) => {
  try {
    ev.target.checked = await invoke('set_open_at_login', { enabled: ev.target.checked })
  } catch (e) {
    ev.target.checked = !ev.target.checked
    showError(String(e))
  }
})
on('check-updates', async (ev) => {
  try {
    ev.target.checked = await invoke('set_check_updates', { enabled: ev.target.checked })
  } catch (e) {
    showError(String(e))
  }
})
function renderUpdate(latest, message) {
  const install = $('install-update')
  install.hidden = !latest
  if (latest) install.textContent = `Update to ${latest} and Restart`
  $('update-result').textContent = message || (latest ? `${latest} is available.` : '')
}

on('check-now', async () => {
  $('update-result').textContent = 'Checking…'
  try {
    const r = await invoke('check_updates')
    renderUpdate(r.latest, r.latest ? `${r.latest} is available.` : 'You have the latest version.')
  } catch (e) {
    renderUpdate(null, `Could not check: ${e}`)
  }
})
on('install-update', async (ev) => {
  ev.target.disabled = true
  ev.target.textContent = 'Downloading…'
  $('update-result').textContent = 'Installing the update; sessiontrace restarts when it is done.'
  try {
    await invoke('install_update')
  } catch (e) {
    ev.target.disabled = false
    renderUpdate(state && state.latestVersion, `The update failed: ${e}`)
  }
})

// Refresh when the window comes back into view (e.g. after connecting from the other window).
window.addEventListener('focus', load)
load()
