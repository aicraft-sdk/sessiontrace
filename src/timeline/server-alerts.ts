// Alert routes for the dashboard's Settings tab (everything stays on this machine):
//   GET  /api/alerts/status.json   the rules, the alerts that fired recently, and what each metric measures
//   POST /api/alerts/add     {"name","metric","threshold","notify":"desktop"|"log","cooldownMins"}
//   POST /api/alerts/remove  {"id"}
//   POST /api/alerts/test    {"id"}   sends one test notification, ignoring threshold and cooldown
// The POST routes change config, so they take the work log's guard (loopback Host and Origin, no cross-site request)
// and a JSON body. Webhook rules (CLI only) are listed, but their URL is never sent to the page, and the page cannot
// create one: the dashboard only sets up notifications that stay on this machine.
import type { IncomingMessage, ServerResponse } from 'http'
import { addAlert, getAlert, loadAlerts, removeAlert, type AlertMetric, type AlertNotify, type AlertRule } from '../alerts/rules.js'
import { loadHistory, type FiredAlert } from '../alerts/history.js'
import { dispatchAlert } from '../alerts/notify.js'
import { rejectReason, sendPrivateJson } from './server-worklog.js'

export const ALERT_METRICS: ReadonlyArray<{ metric: AlertMetric; label: string; unit: 'usd' | 'count'; hint: string }> = [
  { metric: 'session_cost', label: 'Session cost', unit: 'usd', hint: 'One session has cost more than this (USD).' },
  { metric: 'retry_loop', label: 'Retry loops', unit: 'count', hint: 'A session has more than this many tool calls stuck in retry loops.' },
  { metric: 'spend_24h', label: 'Spend in 24 h', unit: 'usd', hint: 'Spend over the last 24 hours from hook token counts (Cursor; Claude Code hooks carry none).' },
  { metric: 'spend_hourly', label: 'Spend in 1 h', unit: 'usd', hint: 'Spend over the last hour from hook token counts (Cursor; Claude Code hooks carry none).' },
]
const METRICS = new Set<string>(ALERT_METRICS.map((m) => m.metric))
const LOCAL_NOTIFY = new Set<string>(['desktop', 'log'])
const HISTORY_ROWS = 100
const MAX_BODY = 4096

export type AlertRuleView = { id: string; name: string; metric: AlertMetric; threshold: number; notify: AlertNotify; cooldownMins: number }
export type AlertsStatus = { rules: AlertRuleView[]; history: FiredAlert[]; metrics: typeof ALERT_METRICS }

export type AlertsRouteDeps = {
  list: () => AlertRule[]
  add: (rule: Omit<AlertRule, 'id'>) => AlertRule
  remove: (id: string) => boolean
  get: (id: string) => AlertRule | undefined
  history: () => FiredAlert[]
  dispatch: (rule: AlertRule, value: number) => Promise<void>
}

const defaultDeps: AlertsRouteDeps = { list: loadAlerts, add: addAlert, remove: removeAlert, get: getAlert, history: loadHistory, dispatch: (r, v) => dispatchAlert(r, v) }

export function viewRule(r: AlertRule): AlertRuleView {
  return { id: r.id, name: r.name, metric: r.condition.metric, threshold: r.condition.threshold, notify: r.notify, cooldownMins: r.cooldownMins }
}

export function alertsStatus(deps: AlertsRouteDeps = defaultDeps): AlertsStatus {
  return { rules: deps.list().map(viewRule), history: deps.history().slice(0, HISTORY_ROWS), metrics: ALERT_METRICS }
}

/** A rule from the page's form, or the reason it is not acceptable. */
export function parseNewRule(body: Record<string, unknown>): Omit<AlertRule, 'id'> | string {
  const name = typeof body['name'] === 'string' ? body['name'].trim() : ''
  if (!name || name.length > 80) return 'name is required (80 characters at most)'
  const metric = body['metric']
  if (typeof metric !== 'string' || !METRICS.has(metric)) return `metric must be one of ${[...METRICS].join(', ')}`
  const threshold = body['threshold']
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0) return 'threshold must be a number of 0 or more'
  const notify = body['notify']
  if (typeof notify !== 'string' || !LOCAL_NOTIFY.has(notify)) return 'notify must be desktop or log'
  const cooldown = body['cooldownMins'] ?? 60
  if (typeof cooldown !== 'number' || !Number.isInteger(cooldown) || cooldown < 0 || cooldown > 10080) return 'cooldownMins must be a whole number of minutes (0 to 10080)'
  return { name, condition: { metric: metric as AlertMetric, op: '>', threshold }, notify: notify as AlertNotify, cooldownMins: cooldown }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let raw = ''
    let tooBig = false
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => { raw += chunk; if (raw.length > MAX_BODY) { tooBig = true; raw = '' } })
    req.on('end', () => {
      if (tooBig) return resolve(null)
      try {
        const v: unknown = JSON.parse(raw)
        resolve(typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
      } catch { resolve(null) }
    })
    req.on('error', () => resolve(null))
  })
}

export async function handleAlerts(req: IncomingMessage, res: ServerResponse, url: URL, deps: AlertsRouteDeps = defaultDeps): Promise<boolean> {
  const path = url.pathname
  if (!path.startsWith('/api/alerts/')) return false
  try {
    if (path === '/api/alerts/status.json') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendPrivateJson(res, 405, { error: 'method not allowed' }); return true }
      sendPrivateJson(res, 200, alertsStatus(deps))
      return true
    }
    if (path !== '/api/alerts/add' && path !== '/api/alerts/remove' && path !== '/api/alerts/test') return false
    if (req.method !== 'POST') { sendPrivateJson(res, 405, { error: 'method not allowed' }); return true }
    const refused = rejectReason(req)
    if (refused) { sendPrivateJson(res, refused.status, { error: refused.error }); return true }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) { sendPrivateJson(res, 415, { error: 'send JSON (content-type: application/json)' }); return true }
    const body = await readJson(req)
    if (body === null) { sendPrivateJson(res, 400, { error: 'invalid JSON body' }); return true }

    if (path === '/api/alerts/add') {
      const rule = parseNewRule(body)
      if (typeof rule === 'string') { sendPrivateJson(res, 400, { error: rule }); return true }
      deps.add(rule)
      sendPrivateJson(res, 200, alertsStatus(deps))
      return true
    }
    const id = typeof body['id'] === 'string' ? body['id'] : ''
    if (path === '/api/alerts/remove') {
      if (!deps.remove(id)) { sendPrivateJson(res, 404, { error: `alert rule "${id}" not found` }); return true }
      sendPrivateJson(res, 200, alertsStatus(deps))
      return true
    }
    // /api/alerts/test
    const rule = deps.get(id)
    if (!rule) { sendPrivateJson(res, 404, { error: `alert rule "${id}" not found` }); return true }
    // A webhook rule made on the command line would send a request: the page only tests rules that stay local.
    if (rule.notify === 'webhook') { sendPrivateJson(res, 409, { error: 'this rule posts to a webhook; test it with `sessiontrace alerts test`' }); return true }
    await deps.dispatch(rule, rule.condition.metric === 'retry_loop' ? rule.condition.threshold + 1 : rule.condition.threshold + 0.01)
    sendPrivateJson(res, 200, { ok: true })
    return true
  } catch (err) {
    sendPrivateJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    return true
  }
}
