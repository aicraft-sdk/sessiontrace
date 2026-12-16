import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleCraftflow, resetCraftflowMemoForTest, type CraftflowRouteDeps } from './server-craftflow.js'
import { parseCraftflowParams } from '../craftflow-metrics/params.js'
import { collectCraftflowMetrics } from '../craftflow-metrics/collector.js'
import { buildCraftflowFixtureTree } from '../__fixtures__/craftflow-metrics/build-tree.js'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'
import { isInside } from '../__fixtures__/worklog/fs-recorder.js'

// Every fs path any module touches during this spec is recorded: nothing may reach the real home.
const fsAccess = vi.hoisted(() => ({ paths: [] as string[], realHome: process.env['HOME'] ?? '' }))
vi.mock('fs', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs')>(), fsAccess.paths))
vi.mock('fs/promises', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs/promises')>(), fsAccess.paths))

const CF_KEYS = ['TOKENTRACKER_CRAFTFLOW_ROOTS', 'TOKENTRACKER_CRAFTFLOW_EXCLUDE'] as const
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_RECAP_CLI', ...CF_KEYS, ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let tree: { root: string; cleanup(): void }
let spy: { collect: ReturnType<typeof vi.fn>; deps: CraftflowRouteDeps }
let handlerServer: Server
let fullServer: Server
let handlerPort = 0
let fullPort = 0

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

function get(port: number, path: string, host?: string, extra: Record<string, string> = {}, method = 'GET'): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { ...(host ? { host } : {}), ...extra } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

const ROUTE = '/api/craftflow-metrics.json'
const json = (r: Res): any => JSON.parse(r.body) // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  const home = mkTmp('tt-cf-home-')
  process.env['HOME'] = home
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-cf-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-cf-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-cf-claude-')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-cf-log-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)
  mkdirSync(process.env['TOKENTRACKER_CACHE_DIR'] as string, { recursive: true })
  writeFileSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'litellm-pricing.json'), JSON.stringify({ timestamp: Date.now(), data: {} }))
  tree = buildCraftflowFixtureTree()
  process.env['TOKENTRACKER_CRAFTFLOW_ROOTS'] = tree.root
  delete process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE'] // the builder's shell may still export it

  const collect = vi.fn(collectCraftflowMetrics)
  spy = {
    collect,
    deps: {
      env: () => ({ roots: process.env['TOKENTRACKER_CRAFTFLOW_ROOTS'], exclude: process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE'] }),
      config: () => Promise.resolve(undefined),
      discover: () => Promise.reject(new Error('discovery must not run in this spec')),
      collect: (o) => collect(o),
      now: () => Date.now(),
      readFolders: () => true,
    },
  }
  handlerServer = createHttpServer((req, res) => {
    void handleCraftflow(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), spy.deps).then((handled) => {
      if (!handled) { res.writeHead(404); res.end('unhandled') }
    })
  })
  await new Promise<void>((r) => handlerServer.listen(0, '127.0.0.1', () => r()))
  handlerPort = (handlerServer.address() as AddressInfo).port

  // server.js (and the providers it pulls in) resolve homedir() at import time: import it only after the isolation above.
  const { listen } = await import('./server.js')
  const l = await listen(0)
  fullServer = l.server
  fullPort = l.port
})

afterAll(async () => {
  await new Promise<void>((r) => handlerServer.close(() => r()))
  await new Promise<void>((r) => fullServer.close(() => r()))
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  tree.cleanup()
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

beforeEach(() => {
  resetCraftflowMemoForTest()
  spy.collect.mockClear()
})

describe('GET /api/craftflow-metrics.json', () => {
  it('serves the fixture: aggregate.count equals workflows.length with an empty path', async () => {
    const r = await get(handlerPort, ROUTE, '127.0.0.1:7878')
    expect(r.status).toBe(200)
    expect(String(r.headers['content-type'])).toBe('application/json; charset=utf-8')
    expect(r.headers['cache-control']).toBe('no-store')
    const b = json(r)
    expect(b.workflows).toHaveLength(6)
    expect(b.aggregate.count).toBe(6)
    expect(b.aggregate.totalDurationSeconds).toBe(4620)
    expect(b.roots).toEqual([tree.root])
    expect(b).toMatchObject({ rootsSource: 'env', excludeSource: 'none', missingRoots: [], excludedPaths: [] })
    expect(b.projectsScanned).toEqual(['a', 'b', 'b2', 'deep/x/y', 'own/sprout'])
    expect(b.projectCursorMarkers).toEqual(['b'])
    expect(b.hostCounts).toEqual({ 'claude-code': 3, cursor: 2, unknown: 1 })
    expect(b.levels).toEqual([['a', 'b', 'b2', 'deep', 'own'], ['sprout', 'x'], ['y']])
    expect(b.projectRows.map((p: { project: string }) => p.project)).toEqual(['a', 'b', 'b2', 'deep/x/y', 'own/sprout'])
    expect(b.diagnostics).toMatchObject({ unreadableDirs: [], skippedFiles: [], invalidContent: [], outsideRoot: [], unmatchedExcludes: [], truncated: null })
  })

  it('no access-control-allow-origin header on any outcome', async () => {
    const ok = await get(handlerPort, ROUTE, '127.0.0.1')
    const denied = await get(handlerPort, ROUTE, 'evil.example')
    const bad = await get(handlerPort, `${ROUTE}?host=bogus`, '127.0.0.1')
    const post = await get(handlerPort, ROUTE, '127.0.0.1', {}, 'POST')
    for (const r of [ok, denied, bad, post]) expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('path filters the already collected workflows', async () => {
    const b = json(await get(handlerPort, `${ROUTE}?path=deep/x`, '127.0.0.1'))
    expect(b.workflows.map((w: { workflowUuid: string }) => w.workflowUuid)).toEqual(['wf7'])
    expect(b.aggregate.count).toBe(1)
    expect(b.hostCounts).toEqual({ 'claude-code': 1, cursor: 0, unknown: 0 })
    // level 0 always lists every top folder; each deeper level lists the children of the chosen prefix (as App.tsx did)
    expect(b.levels).toEqual([['a', 'b', 'b2', 'deep', 'own'], ['x'], ['y']])
    expect(b.projectRows).toHaveLength(1)
  })

  it('host filters the rows but not the host split of the scope', async () => {
    const b = json(await get(handlerPort, `${ROUTE}?host=cursor`, '127.0.0.1'))
    expect(b.workflows.map((w: { workflowUuid: string }) => w.workflowUuid).sort()).toEqual(['wf1', 'wf3'])
    expect(b.aggregate.count).toBe(2)
    expect(b.hostCounts).toEqual({ 'claude-code': 3, cursor: 2, unknown: 1 })
  })

  it('path and host combine; a path that matches nothing is an empty, valid answer', async () => {
    const both = json(await get(handlerPort, `${ROUTE}?path=a&host=claude-code`, '127.0.0.1'))
    expect(both.workflows.map((w: { workflowUuid: string }) => w.workflowUuid)).toEqual(['wf2'])
    const none = await get(handlerPort, `${ROUTE}?path=nothing/here`, '127.0.0.1')
    expect(none.status).toBe(200)
    expect(json(none).aggregate.count).toBe(0)
    expect(json(none).workflows).toEqual([])
  })

  it('since (the dashboard period) keeps only workflows that started at or after it', async () => {
    const past = json(await get(handlerPort, `${ROUTE}?since=2000-01-01T00:00:00.000Z`, '127.0.0.1'))
    expect(past.aggregate.count).toBe(json(await get(handlerPort, ROUTE, '127.0.0.1')).aggregate.count)
    const future = json(await get(handlerPort, `${ROUTE}?since=2999-01-01T00:00:00.000Z`, '127.0.0.1'))
    expect(future.aggregate.count).toBe(0)
    expect(future.levels).toEqual([])
    for (const bad of ['since=yesterday', 'since=2026-01-01', 'since=2026-99-01T00:00:00Z', 'since=2026-01-01T00:00:00Z&since=2026-01-02T00:00:00Z']) {
      expect((await get(handlerPort, `${ROUTE}?${bad}`, '127.0.0.1')).status, bad).toBe(400)
    }
  })

  it('collects once per TTL and again after the memo is reset', async () => {
    await get(handlerPort, ROUTE, '127.0.0.1')
    await get(handlerPort, `${ROUTE}?path=a`, '127.0.0.1')
    expect(spy.collect).toHaveBeenCalledTimes(1)
    resetCraftflowMemoForTest()
    await get(handlerPort, ROUTE, '127.0.0.1')
    expect(spy.collect).toHaveBeenCalledTimes(2)
  })

  it('a changed environment is not served from the memo', async () => {
    await get(handlerPort, ROUTE, '127.0.0.1')
    process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE'] = ''
    try {
      await get(handlerPort, ROUTE, '127.0.0.1')
    } finally {
      delete process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE']
    }
    expect(spy.collect).toHaveBeenCalledTimes(2)
  })

  it('TOKENTRACKER_CRAFTFLOW_EXCLUDE=<root>/own/sprout drops own/sprout, excludeSource env', async () => {
    process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE'] = join(tree.root, 'own', 'sprout')
    try {
      const b = json(await get(handlerPort, ROUTE, '127.0.0.1'))
      expect(b.workflows.map((w: { workflowUuid: string }) => w.workflowUuid).sort()).toEqual(['wf1', 'wf2', 'wf3', 'wf4', 'wf7'])
      expect(b).toMatchObject({ excludeSource: 'env', excludedPaths: [join(tree.root, 'own', 'sprout')] })
      expect(b.aggregate.count).toBe(5)
    } finally {
      delete process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE']
    }
  })

  it('a missing root is reported, the others are still served', async () => {
    process.env['TOKENTRACKER_CRAFTFLOW_ROOTS'] = `${tree.root}:${join(tree.root, 'nope')}`
    try {
      const r = await get(handlerPort, ROUTE, '127.0.0.1')
      expect(r.status).toBe(200)
      const b = json(r)
      expect(b.missingRoots).toEqual([join(tree.root, 'nope')])
      expect(b.workflows).toHaveLength(6)
      expect(b.diagnostics.unreadableDirs).toEqual([join(tree.root, 'nope')])
    } finally {
      process.env['TOKENTRACKER_CRAFTFLOW_ROOTS'] = tree.root
    }
  })

  it('the full server serves the same payload', async () => {
    const r = await get(fullPort, ROUTE, `127.0.0.1:${fullPort}`)
    expect(r.status).toBe(200)
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
    expect(json(r).aggregate.count).toBe(6)
  })

  it('other paths are not handled', async () => {
    expect((await get(handlerPort, '/api/other', '127.0.0.1')).body).toBe('unhandled')
    expect((await get(handlerPort, '/api/craftflow-metrics.json/x', '127.0.0.1')).body).toBe('unhandled')
  })
})

describe('refusals happen before any collector work', () => {
  const cases: Array<[string, string | undefined, Record<string, string>, number]> = [
    ['non-loopback Host', 'evil.example', {}, 403],
    ['LAN Host', '192.168.1.5:7878', {}, 403],
    ['cross-site Origin', '127.0.0.1:7878', { origin: 'https://evil.example' }, 403],
    ['Sec-Fetch-Site cross-site', '127.0.0.1:7878', { 'sec-fetch-site': 'cross-site' }, 403],
  ]
  it.each(cases)('%s -> %i and the collector never runs', async (_name, host, extra, status) => {
    for (const port of [handlerPort, fullPort]) {
      const r = await get(port, ROUTE, host, extra)
      expect(r.status).toBe(status)
      expect(r.body).not.toContain('wf1')
    }
    expect(spy.collect).not.toHaveBeenCalled()
  })

  it('a refused request does not even need valid parameters: 403 wins over 400', async () => {
    const r = await get(handlerPort, `${ROUTE}?host=bogus&path=..`, 'evil.example')
    expect(r.status).toBe(403)
    expect(spy.collect).not.toHaveBeenCalled()
  })

  it('invalid parameters are 400 and the collector never runs', async () => {
    const bad = [
      'path=..', 'path=a/../b', 'path=/etc', 'path=%2Fetc%2Fpasswd', 'path=a%00b', 'path=.',
      `path=${'a'.repeat(1025)}`, `path=${Array.from({ length: 33 }, () => 'a').join('/')}`, 'host=bogus', 'host=ALL', 'host=', 'host=cursor&host=all', 'path=a&path=b',
    ]
    for (const q of bad) {
      const r = await get(handlerPort, `${ROUTE}?${q}`, '127.0.0.1')
      expect(r.status, q).toBe(400)
      expect(typeof json(r).error).toBe('string')
    }
    expect(spy.collect).not.toHaveBeenCalled()
  })

  it('POST is 405 and the collector never runs', async () => {
    const r = await get(handlerPort, ROUTE, '127.0.0.1', {}, 'POST')
    expect(r.status).toBe(405)
    expect(spy.collect).not.toHaveBeenCalled()
  })
})

describe('failures stay generic', () => {
  it('a collector that throws is a 500 without paths or error text', async () => {
    const failing: CraftflowRouteDeps = { ...spy.deps, collect: () => Promise.reject(new Error('EACCES: /secret/place')) }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const srv = createHttpServer((req, res) => {
      void handleCraftflow(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), failing)
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    try {
      const r = await get((srv.address() as AddressInfo).port, ROUTE, '127.0.0.1')
      expect(r.status).toBe(500)
      expect(r.body).toBe(JSON.stringify({ error: 'craftflow metrics unavailable' }))
      expect(r.body).not.toContain('secret')
    } finally {
      quiet.mockRestore()
      await new Promise<void>((r) => srv.close(() => r()))
    }
    // a failed collection is not memoized
    resetCraftflowMemoForTest()
  })
})

async function withServer<T>(deps: CraftflowRouteDeps, fn: (port: number) => Promise<T>): Promise<T> {
  const srv = createHttpServer((req, res) => {
    void handleCraftflow(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), deps)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  try {
    return await fn((srv.address() as AddressInfo).port)
  } finally {
    await new Promise<void>((r) => srv.close(() => r()))
  }
}

describe('memo: single flight, completion stamp, stale-while-revalidate, timeout (fake clock)', () => {
  interface Rig { deps: CraftflowRouteDeps; calls: () => number; signals: AbortSignal[]; clock: { t: number } }
  function rig(over: Partial<CraftflowRouteDeps> & { collect?: CraftflowRouteDeps['collect'] } = {}): Rig {
    const clock = { t: 1_000_000 }
    const signals: AbortSignal[] = []
    let n = 0
    const deps: CraftflowRouteDeps = {
      ...spy.deps,
      now: () => clock.t,
      ttlMs: 60_000,
      hardMaxAgeMs: 300_000,
      timeoutMs: 120_000,
      collect: (o) => {
        n += 1
        if (o.signal) signals.push(o.signal)
        return collectCraftflowMetrics(o)
      },
      ...over,
    }
    return { deps, calls: () => n, signals, clock }
  }
  const body = async (port: number): Promise<{ status: number; count?: number }> => {
    const r = await get(port, ROUTE, '127.0.0.1')
    return r.status === 200 ? { status: 200, count: json(r).aggregate.count } : { status: r.status }
  }

  it('serves from the memo inside the TTL, which is as long as the 60 s browser poll', async () => {
    const x = rig()
    await withServer(x.deps, async (port) => {
      await body(port)
      x.clock.t += 59_999
      await body(port)
      expect(x.calls()).toBe(1)
    })
  })

  it('after the TTL the stale answer is served at once and refreshed in the background, once', async () => {
    const x = rig()
    await withServer(x.deps, async (port) => {
      await body(port)
      x.clock.t += 61_000
      const [a, b] = await Promise.all([body(port), body(port)])
      expect(a).toEqual({ status: 200, count: 6 })
      expect(b).toEqual({ status: 200, count: 6 })
      await vi.waitFor(() => expect(x.calls()).toBe(2))
      await body(port) // the refresh settled: fresh again, no third collection
      expect(x.calls()).toBe(2)
    })
  })

  it('single flight holds until the collection settles, whatever the TTL: concurrent requests share one walk', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => { release = r })
    const x = rig({ collect: async (o) => { await gate; return collectCraftflowMetrics(o) } })
    let started = 0
    const counted: CraftflowRouteDeps = { ...x.deps, collect: (o) => { started += 1; return x.deps.collect(o) } }
    await withServer(counted, async (port) => {
      const first = body(port)
      x.clock.t += 10 * 60_000 // far beyond the TTL and the hard max while the first walk is still running
      const second = body(port)
      await vi.waitFor(() => expect(started).toBe(1))
      release()
      expect(await first).toEqual({ status: 200, count: 6 })
      expect(await second).toEqual({ status: 200, count: 6 })
      expect(started).toBe(1)
    })
  })

  it('a config edit is picked up by the next request: not served from the memo, and never as a stale-while-revalidate answer', async () => {
    let cfg: unknown
    const x = rig()
    const live: CraftflowRouteDeps = { ...x.deps, config: () => Promise.resolve(cfg) }
    await withServer(live, async (port) => {
      expect(await body(port)).toEqual({ status: 200, count: 6 })
      cfg = { exclude: [join(tree.root, 'own', 'sprout')] }
      x.clock.t += 1_000 // inside the TTL
      expect(await body(port)).toEqual({ status: 200, count: 5 })
      cfg = undefined
      x.clock.t += 120_000 // past the TTL, inside the hard max: the edited-config answer must not be served stale
      expect(await body(port)).toEqual({ status: 200, count: 6 })
      expect(x.calls()).toBe(3)
    })
  })

  it('an unchanged config (a new object with the same content) keeps using the memo', async () => {
    const x = rig()
    const same: CraftflowRouteDeps = { ...x.deps, config: () => Promise.resolve({ exclude: [join(tree.root, 'own', 'sprout')] }) }
    await withServer(same, async (port) => {
      await body(port)
      await body(port)
      expect(x.calls()).toBe(1)
    })
  })

  it('the memo age starts when the collection completes, not when it started', async () => {
    const x = rig()
    const slow: CraftflowRouteDeps = { ...x.deps, collect: async (o) => { const r = await x.deps.collect(o); x.clock.t += 100_000; return r } }
    await withServer(slow, async (port) => {
      await body(port) // started at t0, completed at t0 + 100 s
      x.clock.t += 50_000 // 50 s after completion: still fresh although 150 s after the start
      await body(port)
      expect(x.calls()).toBe(1)
      x.clock.t += 20_000 // 70 s after completion: stale, refresh
      await body(port)
      await vi.waitFor(() => expect(x.calls()).toBe(2))
    })
  })

  it('a failed collection is not memoized, and a failed refresh keeps serving the last good answer', async () => {
    let fail = true
    const x = rig()
    const flaky: CraftflowRouteDeps = { ...x.deps, collect: (o) => (fail ? (x.deps.collect(o), Promise.reject(new Error('EIO /secret'))) : x.deps.collect(o)) }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await withServer(flaky, async (port) => {
        expect((await body(port)).status).toBe(500)
        fail = false
        expect(await body(port)).toEqual({ status: 200, count: 6 })
        fail = true
        x.clock.t += 61_000
        expect(await body(port)).toEqual({ status: 200, count: 6 }) // stale, refresh fails in the background
        await vi.waitFor(() => expect(x.calls()).toBe(3))
        await new Promise((r) => setTimeout(r, 30)) // let the failed refresh settle before the next request
        fail = false
        x.clock.t += 1_000
        expect(await body(port)).toEqual({ status: 200, count: 6 })
        await vi.waitFor(() => expect(x.calls()).toBe(4)) // the failed refresh did not stamp the memo: it retries
      })
    } finally {
      quiet.mockRestore()
    }
  })

  it('background refresh failures are logged to stderr, at most once a minute', async () => {
    let fail = false
    const x = rig()
    const flaky: CraftflowRouteDeps = { ...x.deps, collect: (o) => (fail ? Promise.reject(new Error('EIO refresh')) : x.deps.collect(o)) }
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const refreshLogs = (): number => logged.mock.calls.filter((c) => String(c[0]).startsWith('[craftflow] background refresh failed')).length
    const settle = () => new Promise((r) => setTimeout(r, 30))
    try {
      await withServer(flaky, async (port) => {
        await body(port) // good answer
        fail = true
        x.clock.t += 61_000
        expect((await body(port)).status).toBe(200) // stale, refresh fails in the background
        await settle()
        expect(refreshLogs()).toBe(1)
        x.clock.t += 1_000
        await body(port) // another failing refresh inside the minute: not logged again
        await settle()
        expect(refreshLogs()).toBe(1)
        x.clock.t += 70_000
        await body(port)
        await settle()
        expect(refreshLogs()).toBe(2)
      })
    } finally {
      logged.mockRestore()
    }
  })

  it('beyond the hard max age a stale answer is not served: the request waits for a fresh walk or fails', async () => {
    const x = rig()
    let settled = 0
    // the third walk sees one workflow less, so a stale answer (6) and a fresh one (5) can be told apart
    const shrinking: CraftflowRouteDeps = {
      ...x.deps,
      collect: async (o) => {
        try {
          const r = await x.deps.collect(o)
          return x.calls() >= 3 ? { ...r, workflows: r.workflows.slice(1) } : r
        } finally {
          settled += 1
        }
      },
    }
    await withServer(shrinking, async (port) => {
      expect(await body(port)).toEqual({ status: 200, count: 6 })
      x.clock.t += 120_000 // past the TTL, inside the hard max: stale is served (6) while the refresh runs
      expect(await body(port)).toEqual({ status: 200, count: 6 })
      // wait for the background walk to finish (not a fixed sleep: a walk is real file IO, slow on a loaded runner)
      await vi.waitFor(() => expect(settled).toBe(2), { timeout: 10_000 })
      await new Promise((r) => setTimeout(r, 30))
      x.clock.t += 400_000 // far past the hard max since the refresh completed: the request waits for a fresh walk
      expect(await body(port)).toEqual({ status: 200, count: 5 })
    })
  })

  it('a collection that hangs is rejected after the timeout, aborted, and not remembered', async () => {
    let hang = true
    // long enough that the real walk after the hang fits on a slow, loaded runner, short enough to keep the test quick
    const x = rig({ timeoutMs: 1_500 })
    const hanging: CraftflowRouteDeps = {
      ...x.deps,
      collect: (o) => (hang ? new Promise((_r, rej) => { o.signal?.addEventListener('abort', () => rej(new Error('aborted'))) }) : x.deps.collect(o)),
    }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await withServer(hanging, async (port) => {
        const started = Date.now()
        expect((await body(port)).status).toBe(500)
        expect(Date.now() - started).toBeLessThan(5_000)
        hang = false
        expect(await body(port)).toEqual({ status: 200, count: 6 })
      })
    } finally {
      quiet.mockRestore()
    }
  })

  it('the collector gets an abort signal that fires on the timeout', async () => {
    const x = rig({ timeoutMs: 30 })
    const seen: AbortSignal[] = []
    const never: CraftflowRouteDeps = { ...x.deps, collect: (o) => { if (o.signal) seen.push(o.signal); return new Promise(() => undefined) } }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await withServer(never, async (port) => {
        expect((await body(port)).status).toBe(500)
        expect(seen).toHaveLength(1)
        expect(seen[0]?.aborted).toBe(true)
      })
    } finally {
      quiet.mockRestore()
    }
  })
})

describe('discovered roots', () => {
  it('nothing is discovered while project folders may not be read, and the payload says so', async () => {
    const discover = vi.fn(() => Promise.resolve([join(tree.root, 'a')]))
    const deps: CraftflowRouteDeps = { ...spy.deps, env: () => ({}), discover, readFolders: () => false }
    const b = await withServer(deps, async (port) => json(await get(port, ROUTE, '127.0.0.1')))
    expect(discover).not.toHaveBeenCalled()
    expect(b.roots).toEqual([])
    expect(b.projectFolders).toEqual({ read: false })
  })

  it('a discovery failure is a 500 and is not remembered as an empty result', async () => {
    let calls = 0
    const deps: CraftflowRouteDeps = {
      ...spy.deps,
      env: () => ({}),
      discover: () => {
        calls += 1
        return calls === 1 ? Promise.reject(new Error('worklog broke at /secret')) : Promise.resolve([join(tree.root, 'a')])
      },
    }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await withServer(deps, async (port) => {
        const bad = await get(port, ROUTE, '127.0.0.1')
        expect(bad.status).toBe(500)
        expect(bad.body).toBe(JSON.stringify({ error: 'craftflow metrics unavailable' }))
        const ok = await get(port, ROUTE, '127.0.0.1')
        expect(ok.status).toBe(200)
        expect(json(ok).aggregate.count).toBe(2)
      })
    } finally {
      quiet.mockRestore()
    }
    expect(calls).toBe(2)
  })

  it('discovered roots are labelled by their folder name, never "."', async () => {
    const deps: CraftflowRouteDeps = { ...spy.deps, env: () => ({}), discover: () => Promise.resolve([join(tree.root, 'a')]) }
    const b = await withServer(deps, async (port) => json(await get(port, ROUTE, '127.0.0.1')))
    expect(b.rootsSource).toBe('discovered')
    expect(b.workflows.map((w: { project: string; pathSegments: string[] }) => [w.project, w.pathSegments])).toEqual([['a', ['a']], ['a', ['a']]])
    expect(b.levels).toEqual([['a']])
    const filtered = await withServer(deps, async (port) => json(await get(port, `${ROUTE}?path=a`, '127.0.0.1')))
    expect(filtered.aggregate.count).toBe(2)
  })

  it('a discovered root that an exclude covers is dropped before collecting: not in roots, not in the payload at all', async () => {
    const base = mkTmp('tt-cf-excl-')
    for (const p of ['clients/acme-private', 'projects/ok']) {
      mkdirSync(join(base, p, '.craftflow', 'state', 'workflows'), { recursive: true })
      writeFileSync(join(base, p, '.craftflow', 'state', 'workflows', 'w.events.jsonl'), '{"event":"workflow_started","ts":"2026-09-01T10:00:00Z"}\n')
    }
    const deps: CraftflowRouteDeps = {
      ...spy.deps,
      env: () => ({ exclude: join(base, 'clients') }),
      discover: () => Promise.resolve([join(base, 'clients', 'acme-private'), join(base, 'projects', 'ok')]),
    }
    const r = await withServer(deps, async (port) => get(port, ROUTE, '127.0.0.1'))
    const b = json(r)
    expect(r.status).toBe(200)
    expect(b.roots).toEqual([join(base, 'projects', 'ok')])
    expect(b.projectsScanned).toEqual(['ok'])
    expect(b.aggregate.count).toBe(1)
    expect(b.excludedPaths).toEqual([join(base, 'clients')]) // the user's own entry is the only place the folder shows up
    expect(b.diagnostics.unmatchedExcludes).toEqual([]) // the exclude did its job, although the collector never saw that root
    expect(r.body).not.toContain('acme-private')
  })

  it('two discovered roots with the same folder name stay apart', async () => {
    const root = mkTmp('tt-cf-dup-')
    for (const p of ['one/app', 'two/app']) {
      mkdirSync(join(root, p, '.craftflow', 'state', 'workflows'), { recursive: true })
      writeFileSync(join(root, p, '.craftflow', 'state', 'workflows', 'w.events.jsonl'), '{"event":"workflow_started","ts":"2026-09-01T10:00:00Z"}\n')
    }
    const deps: CraftflowRouteDeps = { ...spy.deps, env: () => ({}), discover: () => Promise.resolve([join(root, 'one', 'app'), join(root, 'two', 'app')]) }
    const b = await withServer(deps, async (port) => json(await get(port, ROUTE, '127.0.0.1')))
    expect(b.projectsScanned).toEqual(['one/app', 'two/app'])
    expect(b.aggregate.count).toBe(2)
    const one = await withServer(deps, async (port) => json(await get(port, `${ROUTE}?path=two`, '127.0.0.1')))
    expect(one.workflows).toHaveLength(1)
  })
})

describe('ignored entries reach the payload', () => {
  it('relative and ~ roots and excludes are listed with their reason', async () => {
    const quiet = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const deps: CraftflowRouteDeps = { ...spy.deps, env: () => ({ roots: `${tree.root}:~/nowhere`, exclude: 'rel/x' }) }
    try {
      const b = await withServer(deps, async (port) => json(await get(port, ROUTE, '127.0.0.1')))
      expect(b.roots).toEqual([tree.root])
      expect(b.excludeSource).toBe('env')
      expect(b.ignoredEntries).toEqual([
        { source: 'env-exclude', entry: 'rel/x', reason: 'not an absolute path' },
        { source: 'env-roots', entry: '~/nowhere', reason: 'not an absolute path (~ is not expanded)' },
      ])
    } finally {
      quiet.mockRestore()
    }
  })

  it('a clean setup reports none', async () => {
    const b = json(await get(handlerPort, ROUTE, '127.0.0.1'))
    expect(b.ignoredEntries).toEqual([])
  })
})

describe('parseCraftflowParams', () => {
  it('defaults and trims empty path segments', () => {
    expect(parseCraftflowParams(new URLSearchParams(''))).toEqual({ ok: true, value: { path: [], host: 'all' } })
    expect(parseCraftflowParams(new URLSearchParams('path=a//b/&host=unknown'))).toEqual({ ok: true, value: { path: ['a', 'b'], host: 'unknown' } })
    expect(parseCraftflowParams(new URLSearchParams('path='))).toEqual({ ok: true, value: { path: [], host: 'all' } })
  })

  it('real project names stay reachable: a backslash or a drive-like colon in a folder name is just a name (the filter is never a file path)', () => {
    expect(parseCraftflowParams(new URLSearchParams('path=a%5Cb/C:app/x%3Ay'))).toEqual({ ok: true, value: { path: ['a\\b', 'C:app', 'x:y'], host: 'all' } })
  })

  it('accepts dots inside a name and unicode names', () => {
    expect(parseCraftflowParams(new URLSearchParams('path=my.app/v1.2/proj%20x'))).toEqual({ ok: true, value: { path: ['my.app', 'v1.2', 'proj x'], host: 'all' } })
  })
})

describe('isolation', () => {
  it('no module of this spec read the real home or the real config', () => {
    const real = fsAccess.realHome
    expect(real).not.toBe('')
    const forbidden = ['.config', '.cache', '.claude', '.cursor', 'Library'].map((d) => join(real, d))
    const touched = [...new Set(fsAccess.paths)].filter((p) => forbidden.some((f) => isInside(p, f)))
    expect(touched).toEqual([])
    const stray = [...new Set(fsAccess.paths)].filter((p) => p.includes('/.craftflow/') && !isInside(p, tree.root) && !isInside(p, join('/private', tree.root)) && !made.some((d) => isInside(p, d) || isInside(p, join('/private', d))))
    expect(stray).toEqual([])
  })
})
