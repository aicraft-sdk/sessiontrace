// Workflows view (browser JS): how agents were driven, for everyone. Subagent dispatches, skills and slash commands come
// from Claude Code transcripts (/api/workflows.json); no phases are guessed. When a project uses Craftflow, its
// workflow summary sits below with a link to the full Craftflow page; otherwise an empty state offers the install link.
// The Craftflow scan only runs while this tab or the Craftflow page is open.
// No backticks or template placeholders in here: this text lives inside a String.raw template, and non-ASCII
// characters are written as \u escapes.
export const WORKFLOWS_JS = String.raw`
const WF = { data: null, dataUrl: null, error: null, list: null, cf: null, cfError: null, seq: 0 }

function wfUrl() {
  return '/api/workflows.json?period=' + encodeURIComponent(STATE.period) + '&provider=' + encodeURIComponent(STATE.provider)
}

function wfBars(rows) {
  return uiBars(rows.slice(0, UI_LIST_LIMIT).map(r => ({ label: r.name, value: r.count, display: String(r.count), title: r.name + ': ' + r.count + ' times in ' + r.sessions + (r.sessions === 1 ? ' session' : ' sessions') })), { empty: 'None in this period' })
}

function wfListHref(key) { return '#/workflows/list/' + key }

// The full lists behind "See all".
function wfListDefs(d) {
  const named = (key, title, label, rows) => ({ key: 'workflows:' + key + ':' + STATE.period + ':' + STATE.provider, title: title, backHref: '#/workflows', backLabel: 'Workflows', rows: rows,
    cols: [
      { label: label, render: r => escapeHtml(r.name), sort: r => r.name },
      { label: 'times', align: 'right', render: r => String(r.count), sort: r => r.count },
      { label: 'sessions', align: 'right', render: r => String(r.sessions), sort: r => r.sessions },
    ], text: r => r.name })
  const n = (label, f) => ({ label: label, align: 'right', render: r => String(f(r)), sort: f })
  return {
    subagents: named('subagents', 'Subagents', 'subagent', d.subagents),
    skills: named('skills', 'Skills', 'skill', d.skills),
    commands: named('commands', 'Slash commands', 'command', d.commands),
    projects: { key: 'workflows:projects:' + STATE.period + ':' + STATE.provider, title: 'Projects', backHref: '#/workflows', backLabel: 'Workflows', rows: d.projects,
      cols: [{ label: 'project', render: p => escapeHtml(shortProject(p.project)), sort: p => p.project }, n('sessions', p => p.sessions), n('subagents', p => p.subagents), n('skills', p => p.skills), n('commands', p => p.commands)],
      text: p => p.project },
  }
}

function wfShare(part, total) {
  return total > 0 ? Math.round((part / total) * 100) + '% of ' + total + ' sessions' : 'no sessions'
}

// The Craftflow part of the page: a short summary when workflows exist, else the empty state from web-js-craftflow.ts.
// True when the transcripts already show Craftflow in use: a craftflow:* subagent or skill, or a /craftflow:* command.
function wfCraftflowInUse() {
  const d = WF.data
  if (!d) return false
  const hit = rows => (rows || []).some(r => /^\/?craftflow:/.test(r.name))
  return hit(d.subagents) || hit(d.skills) || hit(d.commands)
}

function wfCraftflowPanel() {
  if (WF.cfError) return uiPanel({ span: 12, title: 'Craftflow', html: uiEmpty('Could not check for Craftflow workflows: ' + WF.cfError) })
  const d = WF.cf
  if (!d) return uiPanel({ span: 12, title: 'Craftflow', html: uiEmpty('Checking your projects for Craftflow workflows\u2026') })
  const a = d.aggregate
  if (!a || !a.count) return '<div class="span-12 wf-cf-empty">' + cfEmptyState(d, wfCraftflowInUse()) + '</div>'
  const phases = Object.entries(a.phaseTotals || {}).sort((x, y) => y[1] - x[1]).slice(0, 5).map(e => e[0] + ' ' + cfFmtSeconds(e[1])).join(', ')
  return uiPanel({ span: 12, title: 'Craftflow', actionHtml: '<a class="ui-see-all accent" href="#/craftflow">Open Craftflow \u2192</a>',
    hint: 'Phases, rework and fix cycles from the .craftflow logs in your projects.',
    html: uiStatRow([
      uiStat({ label: 'Workflows', value: String(a.count) }),
      uiStat({ label: 'Total duration', value: cfFmtSeconds(a.totalDurationSeconds) }),
      uiStat({ label: 'Rework rate', value: cfFmtPct(a.meanReworkRate) }),
      uiStat({ label: 'Agent invocations', value: String(a.totalAgentInvocations) }),
    ]) + (phases ? '<p class="ui-hint">Most time: ' + escapeHtml(phases) + '</p>' : '') })
}

function wfRenderPage(d) {
  const s = d.sessions, t = d.totals
  const note = d.note ? '<div class="diagnostic-banner">' + escapeHtml(d.note) + '</div>' : ''
  return note
    + uiStatRow([
      uiStat({ label: 'Subagent runs', value: String(t.subagents), sub: wfShare(s.withSubagents, s.total), hint: 'Task / Agent tool calls: work handed to a subagent' }),
      uiStat({ label: 'Skill runs', value: String(t.skills), sub: wfShare(s.withSkills, s.total), hint: 'Skill tool calls' }),
      uiStat({ label: 'Slash commands', value: String(t.commands), sub: wfShare(s.withCommands, s.total), hint: 'Commands you typed, such as /review' }),
      uiStat({ label: 'Sessions', value: String(s.total), sub: 'Claude Code, ' + (PERIOD_LABELS[STATE.period] || STATE.period) }),
    ])
    + '<div class="grid">'
    + uiPanel({ span: 4, title: 'Subagents', actionHtml: uiSeeAll(d.subagents.length, wfListHref('subagents')), html: wfBars(d.subagents) })
    + uiPanel({ span: 4, title: 'Skills', actionHtml: uiSeeAll(d.skills.length, wfListHref('skills')), html: wfBars(d.skills) })
    + uiPanel({ span: 4, title: 'Slash commands', actionHtml: uiSeeAll(d.commands.length, wfListHref('commands')), html: wfBars(d.commands) })
    + uiPanel({ span: 12, title: 'By project', actionHtml: uiSeeAll(d.projects.length, wfListHref('projects')), html: uiTable([
        { label: 'project', render: p => escapeHtml(shortProject(p.project)) },
        { label: 'sessions', align: 'right', render: p => String(p.sessions) },
        { label: 'subagents', align: 'right', render: p => String(p.subagents) },
        { label: 'skills', align: 'right', render: p => String(p.skills) },
        { label: 'commands', align: 'right', render: p => String(p.commands) },
      ], d.projects, { limit: UI_LIST_LIMIT, empty: 'No subagents, skills or commands in this period' }) })
    + wfCraftflowPanel()
    + '</div>'
}

async function wfLoad(isBackground) {
  const mine = ++WF.seq
  const url = wfUrl()
  const cfReq = (typeof cfFetch === 'function' ? cfFetch(cfUrl()) : Promise.reject(new Error('unavailable')))
    .then(d => { if (mine === WF.seq) { WF.cf = d; WF.cfError = null } })
    .catch(err => { if (mine === WF.seq) WF.cfError = err && err.message ? err.message : String(err) })
  try {
    const r = await fetch(url)
    const body = await r.json()
    if (!r.ok) throw new Error(body && body.error ? body.error : 'HTTP ' + r.status)
    if (mine !== WF.seq) return false
    WF.data = body; WF.dataUrl = url; WF.error = null
  } catch (err) {
    if (mine !== WF.seq) return false
    WF.error = err && err.message ? err.message : String(err)
    if (WF.dataUrl !== url) WF.data = null
  }
  await cfReq
  return true
}

function wfRender(main, titleEl, metaEl, extra) {
  titleEl.textContent = 'Workflows'
  extra.innerHTML = ''
  const d = WF.data
  metaEl.textContent = d ? 'subagents, skills and commands \u00b7 ' + (PERIOD_LABELS[STATE.period] || STATE.period) : (WF.error ? 'error' : 'loading\u2026')
  let html = ''
  if (WF.error) html += '<div class="cf-error" role="alert">Could not load workflow metrics: ' + escapeHtml(WF.error) + '</div>'
  if (d && WF.list) html += uiListPage(wfListDefs(d)[WF.list])
  else if (d) html += wfRenderPage(d)
  else if (!WF.error) html += '<div class="spinner">Loading\u2026</div>'
  main.innerHTML = html
}

EXTRA_VIEWS.workflows = {
  title: 'Workflows',
  readHash(segments, params) {
    WF.list = segments[0] === 'list' && segments[1] ? decodeURIComponent(segments[1]) : null
    if (params.get('period')) STATE.period = params.get('period')
    if (params.get('provider')) STATE.provider = params.get('provider')
  },
  hash() {
    return '#/workflows' + (WF.list ? '/list/' + encodeURIComponent(WF.list) : '') + trackerQuery()
  },
  load: wfLoad,
  render: wfRender,
  pollMs() { return 60000 },
}
`
