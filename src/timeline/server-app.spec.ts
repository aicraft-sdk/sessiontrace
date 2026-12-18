import { describe, it, expect, vi } from 'vitest'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { buildAppSummary, handleAppSummary, isLoopbackHost, APP_SUMMARY_ROUTE, type AppSummaryDeps } from './server-app.js'
import type { LiveSessionRow } from '../live-sessions.js'

const row = (over: Partial<LiveSessionRow>): LiveSessionRow => ({
  sessionId: 's', cwd: '/work/proj', modelName: 'sonnet', inputTokens: 1, outputTokens: 1,
  totalCostUsd: 0.5, burnRateUsdPerHour: 0, contextPct: null, status: 'live', lastTs: '2026-12-15T10:00:00Z', ...over,
})

const deps = (rows: LiveSessionRow[]): AppSummaryDeps => ({
  today: async () => ({ currency: 'EUR', overview: { cost: 3.25, calls: 40, sessions: 2 } }),
  live: async () => rows,
})

describe('buildAppSummary alerts', () => {
  const NOW = Date.parse('2026-12-17T12:00:00Z')
  const fired = (ts: string) => ({ ts, ruleId: 'r', name: 'n', metric: 'session_cost' as const, value: 6, threshold: 5 })
  it('counts the alerts of the last 24 hours, and none without history', async () => {
    const withHistory = { ...deps([]), now: () => NOW, alerts: () => [fired('2026-12-17T11:00:00Z'), fired('2026-12-16T13:00:00Z'), fired('2026-12-16T11:00:00Z')] }
    expect((await buildAppSummary(withHistory)).alerts).toEqual({ recent: 2 })
    expect((await buildAppSummary(deps([]))).alerts).toEqual({ recent: 0 })
  })
})

describe('buildAppSummary', () => {
  it('reports today and only the live sessions, with project basenames', async () => {
    const s = await buildAppSummary(deps([
      row({ sessionId: 'a', cwd: '/Users/me/code/alpha' }),
      row({ sessionId: 'b', status: 'idle' }),
      row({ sessionId: 'c', status: 'stopped' }),
      row({ sessionId: 'd', cwd: '' }),
    ]))
    expect(s.currency).toBe('EUR')
    expect(s.today).toEqual({ cost: 3.25, estimatedCost: 0, calls: 40, sessions: 2 })
    expect(s.live.count).toBe(2)
    expect(s.live.sessions.map((x) => [x.sessionId, x.project])).toEqual([['a', 'alpha'], ['d', '']])
  })

  it('names today\'s top project and model, and carries the history when there is one', async () => {
    const history = { week: { days: [{ date: '2026-12-10', cost: 1 }], cost: 1 }, month: { cost: 1, estimatedCost: 0, previousCost: 2, previousToDate: 1 } }
    const withTop: AppSummaryDeps = {
      ...deps([]),
      today: async () => ({ currency: 'USD', overview: { cost: 3, calls: 1, sessions: 1 },
        projects: [{ name: '-Users-me-work-api', cost: 1 }, { name: '-Users-me-work-web', cost: 2 }], models: [{ name: 'Sonnet 4.5', cost: 3 }] }),
      history: async () => history,
    }
    const s = await buildAppSummary(withTop)
    expect(s.top).toEqual({ project: 'me/work/web', model: 'Sonnet 4.5' })
    expect(s.history).toEqual(history)
  })

  it('has an empty top and no history when there is none, or when reading it fails', async () => {
    const plain = await buildAppSummary(deps([]))
    expect(plain.top).toEqual({ project: '', model: '' })
    expect(plain.history).toBeUndefined()
    const failing = await buildAppSummary({ ...deps([]), history: async () => { throw new Error('boom') } })
    expect(failing.history).toBeUndefined()
  })

  it('caps the rows but keeps the full count', async () => {
    const rows = Array.from({ length: 14 }, (_, i) => row({ sessionId: `s${i}` }))
    const s = await buildAppSummary(deps(rows))
    expect(s.live.count).toBe(14)
    expect(s.live.sessions).toHaveLength(10)
  })
})

async function serveWith(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; port: number }> {
  const server = createServer(handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { server, port: (server.address() as AddressInfo).port }
}

function call(port: number, path: string, method = 'GET', host?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: host ? { host } : {} }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('handleAppSummary', () => {
  const sendJson = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  it('answers its route and leaves every other path alone', async () => {
    const unhandled = vi.fn()
    const { server, port } = await serveWith(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      if (await handleAppSummary(req, res, path, sendJson, deps([row({})]))) return
      unhandled(path)
      res.end('unhandled')
    })
    try {
      const ok = await call(port, APP_SUMMARY_ROUTE)
      expect(ok.status).toBe(200)
      expect(JSON.parse(ok.body).live.count).toBe(1)
      expect((await call(port, APP_SUMMARY_ROUTE, 'POST')).status).toBe(405)
      expect((await call(port, '/api/app/other')).body).toBe('unhandled')
      expect(unhandled).toHaveBeenCalledWith('/api/app/other')
    } finally {
      server.close()
    }
  })
})

describe('isLoopbackHost', () => {
  it.each([
    ['127.0.0.1', true], ['127.0.0.1:7879', true], ['localhost:7879', true], ['LOCALHOST', true], ['[::1]:7879', true],
    ['evil.example:7879', false], ['127.0.0.1.evil.example', false], ['localhost.evil.example:80', false],
    ['', false], [undefined, false], ['0.0.0.0:7879', false],
  ])('%s -> %s', (host, expected) => {
    expect(isLoopbackHost(host as string | undefined)).toBe(expected)
  })
})
