import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import vm from 'node:vm'
import { handleAlerts, parseNewRule, type AlertsRouteDeps } from './server-alerts.js'
import type { AlertRule } from '../alerts/rules.js'
import { ALERTS_JS } from './web-js-alerts.js'
import { UI_JS } from './web-js-ui.js'
import { JS } from './web-js.js'
import { HTML } from './web-html.js'
import { escapeHtml } from '../__fixtures__/craftflow-web/render-kit.js'

let rules: AlertRule[] = []
const dispatch = vi.fn(async () => {})
const deps: AlertsRouteDeps = {
  list: () => rules,
  add: (r) => { const n = { id: `r${rules.length + 1}`, ...r }; rules.push(n); return n },
  remove: (id) => { const n = rules.length; rules = rules.filter((r) => r.id !== id); return rules.length < n },
  get: (id) => rules.find((r) => r.id === id),
  history: () => [{ ts: '2026-12-17T10:00:00Z', ruleId: 'r1', name: 'big', metric: 'session_cost', value: 6, threshold: 5, sessionId: 's1' }],
  dispatch,
}

let server: Server
let base = ''
beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (!(await handleAlerts(req, res, new URL(req.url ?? '/', 'http://x'), deps))) { res.writeHead(404); res.end() }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const NEW = { name: 'big', metric: 'session_cost', threshold: 5, notify: 'desktop', cooldownMins: 30 }

describe('alerts routes', () => {
  it('lists rules, history and metrics; adds, tests and removes a rule', async () => {
    rules = []
    const empty = await (await fetch(base + '/api/alerts/status.json')).json()
    expect(empty).toMatchObject({ rules: [], history: [{ name: 'big' }] })
    expect(empty.metrics.map((m: { metric: string }) => m.metric)).toContain('retry_loop')
    const added = await (await post('/api/alerts/add', NEW)).json()
    expect(added.rules).toEqual([{ id: 'r1', name: 'big', metric: 'session_cost', threshold: 5, notify: 'desktop', cooldownMins: 30 }])
    expect((await post('/api/alerts/test', { id: 'r1' })).status).toBe(200)
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), 5.01)
    expect((await post('/api/alerts/remove', { id: 'r1' })).status).toBe(200)
    expect((await post('/api/alerts/remove', { id: 'r1' })).status).toBe(404)
    expect((await post('/api/alerts/test', { id: 'nope' })).status).toBe(404)
  })

  it('never sends a webhook URL to the page, and will not test or create webhook rules', async () => {
    rules = [{ id: 'w1', name: 'hook', notify: 'webhook', webhookUrl: 'https://example.test/secret-token', cooldownMins: 5, condition: { metric: 'spend_24h', op: '>', threshold: 1 } }]
    const text = await (await fetch(base + '/api/alerts/status.json')).text()
    expect(text).not.toContain('secret-token')
    expect((await post('/api/alerts/test', { id: 'w1' })).status).toBe(409)
    expect((await post('/api/alerts/add', { ...NEW, notify: 'webhook' })).status).toBe(400)
  })

  it('takes the same guard as the other settings routes', async () => {
    expect((await post('/api/alerts/add', NEW, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await fetch(base + '/api/alerts/add')).status).toBe(405)
    expect((await fetch(base + '/api/alerts/add', { method: 'POST', body: 'x=1', headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    expect((await fetch(base + '/api/alerts/other')).status).toBe(404)
  })

  it('validates a new rule', () => {
    expect(parseNewRule(NEW)).toMatchObject({ name: 'big', condition: { metric: 'session_cost', threshold: 5 }, cooldownMins: 30 })
    for (const bad of [{ ...NEW, name: ' ' }, { ...NEW, metric: 'x' }, { ...NEW, threshold: -1 }, { ...NEW, threshold: '5' }, { ...NEW, cooldownMins: 1.5 }, { ...NEW, notify: 'webhook' }]) {
      expect(typeof parseNewRule(bad)).toBe('string')
    }
    expect(parseNewRule({ ...NEW, cooldownMins: undefined })).toMatchObject({ cooldownMins: 60 })
  })
})

describe('alerts view', () => {
  it('ships in the page, ASCII only, and shows 8 fired alerts with See all', () => {
    expect(JS).toContain('EXTRA_VIEWS.alerts')
    expect(HTML).toContain('.al-form')
    expect(/^[\x00-\x7f]*$/.test(ALERTS_JS)).toBe(true)
    expect(ALERTS_JS.includes('`') || ALERTS_JS.includes('${')).toBe(false)
    const main = { innerHTML: '' }
    const ctx = vm.createContext({ escapeHtml, EXTRA_VIEWS: {}, render: () => {}, shortSession: (s: string) => s, fmtDate: (d: string) => d, fmtCost: (n: number) => '$' + n })
    vm.runInContext(UI_JS + ALERTS_JS, ctx)
    ctx.main = main
    ctx.D = {
      rules: [{ id: 'r1', name: '<b>big</b>', metric: 'session_cost', threshold: 5, notify: 'desktop', cooldownMins: 30 }],
      history: Array.from({ length: 11 }, (_, i) => ({ ts: 't' + i, ruleId: 'r1', name: 'big', metric: 'session_cost', value: 6, threshold: 5, sessionId: 's' + i })),
      metrics: [{ metric: 'session_cost', label: 'Session cost', unit: 'usd', hint: '' }, { metric: 'retry_loop', label: 'Retry loops', unit: 'count', hint: '' }],
    }
    vm.runInContext('AL.data = D; alRender(main, { textContent: "" }, { textContent: "" }, { innerHTML: "" })', ctx)
    expect(main.innerHTML).toContain('See all (11)')
    expect(main.innerHTML).not.toContain('<b>big</b>')
    expect(main.innerHTML).toContain('over $5')
    expect(main.innerHTML).toContain('alAdd()')
  })
})
