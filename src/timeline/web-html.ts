import { CSS } from './web-css.js'
import { WORKLOG_CSS } from './web-css-worklog.js'
import { CRAFTFLOW_CSS } from './web-css-craftflow.js'
import { DEBUG_CSS } from './web-css-debug.js'
import { JS } from './web-js.js'
import { SETTINGS_CSS } from './web-js-settings.js'
import { UI_CSS } from './web-js-ui.js'
import { SEARCH_CSS } from './web-js-search.js'
import { COMPARE_CSS } from './web-js-compare.js'
import { ALERTS_CSS } from './web-js-alerts.js'

// Single-page shell. The sidebar nav, topbar filters, and content
// container are static; the JS module hydrates and routes between
// the two views (tracker dashboard / context timeline).
export const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sessiontrace</title>
<style>${CSS}${UI_CSS}${SEARCH_CSS}${COMPARE_CSS}${ALERTS_CSS}${WORKLOG_CSS}${CRAFTFLOW_CSS}${SETTINGS_CSS}${DEBUG_CSS}</style>
</head>
<body>
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <svg class="logo" viewBox="0 0 64 64" aria-hidden="true">
        <rect width="64" height="64" rx="14" fill="#1b2438"/>
        <rect x="12" y="15" width="30" height="7" rx="3.5" fill="#ebf0fa"/><circle cx="47" cy="18.5" r="4.5" fill="#40d6b4"/>
        <rect x="12" y="28.5" width="20" height="7" rx="3.5" fill="#ebf0fa"/><circle cx="37" cy="32" r="4.5" fill="#40d6b4"/>
        <rect x="12" y="42" width="26" height="7" rx="3.5" fill="#ebf0fa"/><circle cx="43" cy="45.5" r="4.5" fill="#40d6b4"/>
      </svg>
      <div><h1>sessiontrace</h1><div class="tag">agent sessions, on this machine</div></div>
    </div>
    <div class="version-line"><span id="st-version"></span><a id="st-update-badge" class="badge accent" href="#/settings" hidden></a></div>
    <div class="sidebar-search"><input id="search-box" type="search" placeholder="Search sessions\u2026" aria-label="Search all sessions" maxlength="200" onkeydown="if(event.key==='Enter'){srSubmit(this.value)}"/></div>
    <div class="nav-item active" role="button" tabindex="0" data-view="tracker"><span class="icon">▦</span><span>Token Tracker</span></div>
    <div class="nav-item" role="button" tabindex="0" data-view="timeline"><span class="icon">↯</span><span>Context Timeline</span></div>
    <div class="nav-item" role="button" tabindex="0" data-view="worklog"><span class="icon">▤</span><span>Work Log</span></div>
    <div class="nav-item" role="button" tabindex="0" data-view="workflows"><span class="icon">\u25C8</span><span>Workflows</span></div>
    <div class="nav-item nav-settings" role="button" tabindex="0" data-view="settings"><span class="icon">\u2699\uFE0E</span><span>Settings</span></div>
    <div class="footer">
      <span class="cli-only">hooks: <code>sessiontrace init-hooks</code><br></span>
      docs: <a href="https://github.com/aicraft-sdk/sessiontrace">github</a>
    </div>
  </aside>
  <main>
    <header class="topbar">
      <h2 id="topbar-title">Token Tracker</h2>
      <span class="meta" id="topbar-meta">loading…</span>
      <div class="filters">
        <span id="topbar-extra"></span>
        <label>period</label>
        <select id="period">
          <option value="today">today</option>
          <option value="week" selected>7 days</option>
          <option value="30days">30 days</option>
          <option value="month">this month</option>
          <option value="all">all time</option>
        </select>
        <label>provider</label>
        <select id="provider">
          <option value="all" selected>all</option>
          <option value="claude">claude</option>
          <option value="cursor">cursor</option>
        </select>
      </div>
    </header>
    <div class="content" id="content"><div class="spinner">Loading…</div></div>
  </main>
</div>
<script>${JS}</script>
</body>
</html>`
