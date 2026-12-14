import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createServer as createHttpServer, request, type IncomingMessage, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { handleWorklog, isLoopbackHost, rejectReason, setWorklogServiceForTest, sendPrivateJson } from './server-worklog.js'
import { createWorklogService, type WorklogService } from '../worklog/service.js'
import { fixtureDeps, fixtureTmpRoots, FIXTURE_CLAUDE_DIR, DATA_PATH_ENV_KEYS, isolateDataPathEnv, unexpectedRecapCalls } from '../__fixtures__/worklog/fixture-deps.js'
import { recordFs, outsideRoots, isInside } from '../__fixtures__/worklog/fs-recorder.js'

// Every fs path any source module touches while this spec runs is recorded, so
// "no real user data is read" is asserted rather than assumed.
const fsAccess = vi.hoisted(() => ({ paths: [] as string[], realHome: process.env['HOME'] ?? '' }))
vi.mock('fs', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs')>(), fsAccess.paths))
vi.mock('fs/promises', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs/promises')>(), fsAccess.paths))

const MIN = 60_000

// Env isolation block (plan Task 2.6 seam 3): any default path that slips past
// the injected service resolves into empty temp dirs, never real user data.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_RECAP_CLI', 'TZ', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let handlerServer: Server
let fullServer: Server
// server.js (and the providers it pulls in) resolve homedir() at import time, so it
// must be imported only after the env isolation in beforeAll.
let listen: typeof import('./server.js').listen
let handlerPort = 0
let fullPort = 0

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

function get(port: number, path: string, host?: string, extra: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { ...(host ? { host } : {}), ...extra } }, (res) => {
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

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['TZ'] = 'Europe/Madrid'
  const home = mkTmp('tt-wl-home-')
  process.env['HOME'] = home
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-wl-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-wl-config-')
  process.env['CLAUDE_CONFIG_DIR'] = FIXTURE_CLAUDE_DIR
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-wl-log-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)
  // models.ts reads <TOKENTRACKER_CACHE_DIR>/litellm-pricing.json and would otherwise fetch LiteLLM.
  mkdirSync(process.env['TOKENTRACKER_CACHE_DIR'] as string, { recursive: true })
  writeFileSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'litellm-pricing.json'), JSON.stringify({ timestamp: Date.now(), data: {} }))

  const svc = createWorklogService(fixtureDeps())
  // indexing is real now: wait for the (tiny) fixture pass so status.json is deterministic.
  await svc.status()
  await svc.settled()
  handlerServer = createHttpServer((req, res) => {
    void handleWorklog(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), () => Promise.resolve(svc)).then((handled) => {
      if (!handled) { res.writeHead(404); res.end('unhandled') }
    })
  })
  await new Promise<void>((r) => handlerServer.listen(0, '127.0.0.1', () => r()))
  handlerPort = (handlerServer.address() as AddressInfo).port

  const fullSvc = createWorklogService(fixtureDeps())
  await fullSvc.status()
  await fullSvc.settled()
  setWorklogServiceForTest(fullSvc)
  ;({ listen } = await import('./server.js'))
  const l = await listen(0)
  fullServer = l.server
  fullPort = l.port
})

afterAll(async () => {
  setWorklogServiceForTest(null)
  await new Promise<void>((r) => handlerServer.close(() => r()))
  await new Promise<void>((r) => fullServer.close(() => r()))
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

describe('isLoopbackHost', () => {
  it('isLoopbackHost accepts 127.0.0.1, localhost, [::1] with optional :port and rejects others', () => {
    for (const h of ['127.0.0.1', '127.0.0.1:7878', 'localhost', 'localhost:7878', '[::1]', '[::1]:7878', 'LOCALHOST:1']) {
      expect(isLoopbackHost(h), h).toBe(true)
    }
    for (const h of ['evil.example', '192.168.1.5:7878', '0.0.0.0', 'localhost.evil.example', '127.0.0.1.evil.example', 'localhost:abc', '', undefined]) {
      expect(isLoopbackHost(h), String(h)).toBe(false)
    }
  })
})

describe('handleWorklog routes', () => {
  it('day.json 200 with exact activeMs', async () => {
    const r = await get(handlerPort, '/api/worklog/day.json?date=2026-09-30', '127.0.0.1:7878')
    expect(r.status).toBe(200)
    expect(String(r.headers['content-type'])).toContain('application/json')
    const body = JSON.parse(r.body)
    expect(body.date).toBe('2026-09-30')
    expect(body.activeMs).toBe(70 * MIN)
    expect(body.projects.map((p: { project: { key: string }; activeMs: number }) => [p.project.key, p.activeMs])).toEqual([
      ['/fx/proj-a', 55 * MIN],
      ['/fx/proj-b', 15 * MIN],
    ])
  })

  it('hidden query param excludes projects', async () => {
    const r = await get(handlerPort, '/api/worklog/day.json?date=2026-09-30&hidden=%2Ffx%2Fproj-b', 'localhost:7878')
    const body = JSON.parse(r.body)
    expect(body.activeMs).toBe(55 * MIN)
    expect(body.hiddenCount).toBe(1)
  })

  it('day.json defaults to today when date is absent', async () => {
    const r = await get(handlerPort, '/api/worklog/day.json', '127.0.0.1')
    expect(r.status).toBe(200)
    expect(JSON.parse(r.body).date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('status.json returns sources and indexing', async () => {
    const r = await get(handlerPort, '/api/worklog/status.json', '127.0.0.1')
    expect(r.status).toBe(200)
    const body = JSON.parse(r.body)
    expect(body.sources.claude.found).toBe(true)
    expect(body.indexing).toEqual({ done: true, percent: 100 })
  })

  it('bad date 400', async () => {
    for (const bad of ['2026-13-01', 'abc', '2026-02-30']) {
      const r = await get(handlerPort, `/api/worklog/day.json?date=${bad}`, '127.0.0.1')
      expect(r.status, bad).toBe(400)
      expect(typeof JSON.parse(r.body).error).toBe('string')
    }
  })

  it('Host evil.example 403', async () => {
    const r = await get(handlerPort, '/api/worklog/day.json?date=2026-09-30', 'evil.example')
    expect(r.status).toBe(403)
    expect(r.body).not.toContain('proj-a')
  })

  it('Host 192.168.1.5:7878 403', async () => {
    const r = await get(handlerPort, '/api/worklog/status.json', '192.168.1.5:7878')
    expect(r.status).toBe(403)
  })

  it('Host localhost:7878 and [::1]:7878 200', async () => {
    expect((await get(handlerPort, '/api/worklog/status.json', 'localhost:7878')).status).toBe(200)
    expect((await get(handlerPort, '/api/worklog/status.json', '[::1]:7878')).status).toBe(200)
  })

  it('no access-control-allow-origin header', async () => {
    const ok = await get(handlerPort, '/api/worklog/status.json', '127.0.0.1')
    const denied = await get(handlerPort, '/api/worklog/status.json', 'evil.example')
    const bad = await get(handlerPort, '/api/worklog/day.json?date=x', '127.0.0.1')
    for (const r of [ok, denied, bad]) expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('unknown /api/worklog/nope 404', async () => {
    const r = await get(handlerPort, '/api/worklog/nope', '127.0.0.1')
    expect(r.status).toBe(404)
  })

  it('non-worklog paths are not handled', async () => {
    const r = await get(handlerPort, '/api/other', '127.0.0.1')
    expect(r.body).toBe('unhandled')
  })

  it('sendPrivateJson writes the status, JSON body and no CORS header', async () => {
    const srv = createHttpServer((_req, res) => sendPrivateJson(res, 418, { ok: true }))
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as AddressInfo).port
    const r = await get(port, '/')
    await new Promise<void>((res) => srv.close(() => res()))
    expect(r.status).toBe(418)
    expect(JSON.parse(r.body)).toEqual({ ok: true })
    expect(String(r.headers['content-type'])).toBe('application/json; charset=utf-8')
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })
})

async function withHandler<T>(getSvc: () => Promise<WorklogService>, fn: (port: number) => Promise<T>): Promise<T> {
  const srv = createHttpServer((req, res) => {
    void handleWorklog(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), getSvc).then((handled) => {
      if (!handled) { res.writeHead(404); res.end('unhandled') }
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  try {
    return await fn((srv.address() as AddressInfo).port)
  } finally {
    await new Promise<void>((r) => srv.close(() => r()))
  }
}

function stubService(over: Partial<WorklogService> = {}): WorklogService & { day: ReturnType<typeof vi.fn> } {
  const day = vi.fn(() => Promise.resolve({ date: 'stub' }))
  return { today: () => '2026-06-15', status: () => Promise.resolve({}), ...over, day } as unknown as WorklogService & { day: ReturnType<typeof vi.fn> }
}

describe('handleWorklog guard-then-work (REM-FIX 2)', () => {
  it('a foreign Host never invokes the service getter', async () => {
    const getSvc = vi.fn(() => Promise.resolve(stubService()))
    await withHandler(getSvc, async (port) => {
      expect((await get(port, '/api/worklog/day.json?date=2026-09-30', 'evil.example')).status).toBe(403)
      expect((await get(port, '/api/worklog/status.json', '192.168.1.5')).status).toBe(403)
    })
    expect(getSvc).not.toHaveBeenCalled()
  })

  it('bad date and unknown route answer without building the service', async () => {
    const getSvc = vi.fn(() => Promise.resolve(stubService()))
    await withHandler(getSvc, async (port) => {
      expect((await get(port, '/api/worklog/day.json?date=2026-13-01', '127.0.0.1')).status).toBe(400)
      expect((await get(port, '/api/worklog/nope', '127.0.0.1')).status).toBe(404)
    })
    expect(getSvc).not.toHaveBeenCalled()
  })

  it('a rejecting getter yields a private 500 with no CORS header and no error text', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await withHandler(() => Promise.reject(new Error('EACCES: /Users/secret/path')), async (port) => {
        const r = await get(port, '/api/worklog/day.json?date=2026-09-30', '127.0.0.1')
        expect(r.status).toBe(500)
        expect(JSON.parse(r.body)).toEqual({ error: 'work log unavailable' })
        expect(r.body).not.toContain('secret')
        expect(r.headers['access-control-allow-origin']).toBeUndefined()
      })
      expect(err).toHaveBeenCalled()
    } finally {
      err.mockRestore()
    }
  })

  it('a service method that throws is also reported without its message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const svc = stubService({ status: () => Promise.reject(new Error('/private/leak')) })
      await withHandler(() => Promise.resolve(svc), async (port) => {
        const r = await get(port, '/api/worklog/status.json', '127.0.0.1')
        expect(r.status).toBe(500)
        expect(r.body).not.toContain('leak')
      })
    } finally {
      err.mockRestore()
    }
  })

  it('a loopback request still reaches the service', async () => {
    const svc = stubService()
    await withHandler(() => Promise.resolve(svc), async (port) => {
      expect((await get(port, '/api/worklog/day.json?date=2026-09-30', '127.0.0.1:7878')).status).toBe(200)
    })
    expect(svc.day).toHaveBeenCalledWith('2026-09-30', [])
  })

  it('the default date comes from the service clock (svc.today())', async () => {
    const svc = stubService()
    await withHandler(() => Promise.resolve(svc), async (port) => {
      await get(port, '/api/worklog/day.json', '127.0.0.1')
    })
    expect(svc.day).toHaveBeenCalledWith('2026-06-15', [])
  })

  it('repeated hidden= params are read whole: a key with a comma hides that key', async () => {
    const svc = stubService()
    await withHandler(() => Promise.resolve(svc), async (port) => {
      const r = await get(port, '/api/worklog/day.json?date=2026-09-30&hidden=%2FUsers%2Fme%2Fa%2Cb&hidden=%2Fx', '127.0.0.1')
      expect(r.status).toBe(200)
    })
    expect(svc.day).toHaveBeenCalledWith('2026-09-30', ['/Users/me/a,b', '/x'])
  })

  it('200 hidden keys are accepted, 201 or a key over 1024 chars is a 400', async () => {
    const svc = stubService()
    const q = (keys: string[]) => keys.map((k) => '&hidden=' + encodeURIComponent(k)).join('')
    const keys = (n: number) => Array.from({ length: n }, (_, i) => '/k/' + i)
    await withHandler(() => Promise.resolve(svc), async (port) => {
      expect((await get(port, '/api/worklog/day.json?date=2026-09-30' + q(keys(200)), '127.0.0.1')).status).toBe(200)
      expect((await get(port, '/api/worklog/day.json?date=2026-09-30' + q(keys(201)), '127.0.0.1')).status).toBe(400)
      expect((await get(port, '/api/worklog/day.json?date=2026-09-30' + q(['/' + 'x'.repeat(1025)]), '127.0.0.1')).status).toBe(400)
      expect((await get(port, '/api/worklog/day.json?date=2026-09-30' + q(['/' + 'x'.repeat(1023)]), '127.0.0.1')).status).toBe(200)
    })
    expect(svc.day).toHaveBeenCalledTimes(2)
  })
})

/** Sends a hand-written request so duplicate Host headers and absolute-form targets reach the server unmodified. */
function raw(port: number, head: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => sock.write(head + '\r\nConnection: close\r\n\r\n'))
    let data = ''
    sock.setEncoding('utf8')
    sock.on('data', (c: string) => { data += c })
    sock.on('error', reject)
    sock.on('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0), body: data.slice(data.indexOf('\r\n\r\n') + 4) }))
  })
}

describe('rejectReason with a fake request', () => {
  const fake = (rawHeaders: string[], url = '/api/worklog/day.json'): IncomingMessage =>
    ({ rawHeaders, headers: { host: rawHeaders[rawHeaders.findIndex((h, i) => i % 2 === 0 && h.toLowerCase() === 'host') + 1] }, url }) as unknown as IncomingMessage

  it('two Host entries (any case) are exactly 400 duplicate host header, even when both are loopback', () => {
    expect(rejectReason(fake(['Host', '127.0.0.1', 'Host', 'evil.example']))).toEqual({ status: 400, error: 'duplicate host header' })
    expect(rejectReason(fake(['Host', '127.0.0.1', 'HOST', '127.0.0.1']))).toEqual({ status: 400, error: 'duplicate host header' })
  })

  it('a single loopback Host (and a value that merely equals "host") is not a duplicate', () => {
    expect(rejectReason(fake(['Host', '127.0.0.1']))).toBeNull()
    expect(rejectReason(fake(['X-Forwarded-For', 'host', 'Host', '127.0.0.1']))).toBeNull()
  })
})

describe('handleWorklog request guard (REM-FIX 3: cross-site, host edge cases)', () => {
  const day = '/api/worklog/day.json?date=2026-09-30'

  it('Sec-Fetch-Site cross-site and unknown values are 403 without building the service or a CORS header', async () => {
    const getSvc = vi.fn(() => Promise.resolve(stubService()))
    await withHandler(getSvc, async (port) => {
      for (const v of ['cross-site', 'same-site', 'bogus', 'cross-site, same-origin']) {
        const r = await get(port, day, '127.0.0.1', { 'sec-fetch-site': v })
        expect(r.status, v).toBe(403)
        expect(r.headers['access-control-allow-origin']).toBeUndefined()
        expect(r.body).not.toContain('stub')
      }
    })
    expect(getSvc).not.toHaveBeenCalled()
  })

  it('same-origin, none and absent Sec-Fetch-Site are served; same-site is served only with a loopback Origin', async () => {
    const svc = stubService()
    await withHandler(() => Promise.resolve(svc), async (port) => {
      for (const v of ['same-origin', 'none']) expect((await get(port, day, '127.0.0.1', { 'sec-fetch-site': v })).status, v).toBe(200)
      expect((await get(port, day, '127.0.0.1')).status).toBe(200)
      expect((await get(port, day, '127.0.0.1', { 'sec-fetch-site': 'same-site', origin: 'http://localhost:3000' })).status).toBe(200)
    })
    expect(svc.day).toHaveBeenCalledTimes(4)
  })

  it('a non-loopback or opaque Origin is 403, a loopback Origin is served', async () => {
    const getSvc = vi.fn(() => Promise.resolve(stubService()))
    await withHandler(getSvc, async (port) => {
      for (const o of ['https://evil.example', 'http://localhost.evil.example', 'null', 'not a url', 'http://127.0.0.1.evil.example:7878']) {
        expect((await get(port, day, '127.0.0.1', { origin: o })).status, o).toBe(403)
      }
      expect(getSvc).not.toHaveBeenCalled()
      for (const o of ['http://127.0.0.1:7878', 'http://localhost:7878', 'http://[::1]:7878']) {
        expect((await get(port, day, '127.0.0.1', { origin: o })).status, o).toBe(200)
      }
    })
  })

  it('live socket: a cross-site browser-style request (Host loopback, Sec-Fetch-Site cross-site, Origin evil) is 403 on the full server', async () => {
    const r = await get(fullPort, day, '127.0.0.1', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' })
    expect(r.status).toBe(403)
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('duplicate Host headers are rejected', async () => {
    const getSvc = vi.fn(() => Promise.resolve(stubService()))
    await withHandler(getSvc, async (port) => {
      const r = await raw(port, `GET ${day} HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: evil.example`)
      // Both the status and the handler's own error body: proves the guard in rejectReason answered, not Node's parser.
      expect([r.status, JSON.parse(/\{.*\}/s.exec(r.body)![0])]).toEqual([400, { error: 'duplicate host header' }])
      const r2 = await raw(port, `GET ${day} HTTP/1.1\r\nHost: 127.0.0.1\r\nhost: 127.0.0.1`)
      expect([r2.status, JSON.parse(/\{.*\}/s.exec(r2.body)![0])]).toEqual([400, { error: 'duplicate host header' }])
      const ok = await raw(port, `GET ${day} HTTP/1.1\r\nHost: 127.0.0.1`)
      expect(ok.status).toBe(200)
    })
    expect(getSvc).toHaveBeenCalledTimes(1)
  })

  it('an absolute-form target with a non-loopback authority is 403 even when Host is loopback', async () => {
    const getSvc = vi.fn(() => Promise.resolve(stubService()))
    await withHandler(getSvc, async (port) => {
      const bad = await raw(port, `GET http://evil.example${day} HTTP/1.1\r\nHost: 127.0.0.1`)
      expect(bad.status).toBe(403)
      const ok = await raw(port, `GET http://localhost:7878${day} HTTP/1.1\r\nHost: 127.0.0.1`)
      expect(ok.status).toBe(200)
    })
    expect(getSvc).toHaveBeenCalledTimes(1)
  })

  it('isLoopbackHost rejects ports outside 1-65535', () => {
    for (const h of ['127.0.0.1:0', '127.0.0.1:65536', 'localhost:99999', '[::1]:00000']) expect(isLoopbackHost(h), h).toBe(false)
    for (const h of ['127.0.0.1:1', 'localhost:65535', '[::1]:00080']) expect(isLoopbackHost(h), h).toBe(true)
  })

  it('hidden keys whose encoded size passes the request-line budget are a 400 before the service is built', async () => {
    const getSvc = vi.fn(() => Promise.resolve(stubService()))
    const q = (n: number) => Array.from({ length: n }, (_, i) => '&hidden=' + encodeURIComponent('/' + String(i) + 'x'.repeat(1000))).join('')
    await withHandler(getSvc, async (port) => {
      expect((await get(port, day + q(9), '127.0.0.1')).status).toBe(400)
      expect(getSvc).not.toHaveBeenCalled()
      expect((await get(port, day + q(6), '127.0.0.1')).status).toBe(200)
    })
  })
})

describe('server.ts integration', () => {
  it('listen(0) route uses the injected service', async () => {
    const r = await get(fullPort, '/api/worklog/day.json?date=2026-09-30', '127.0.0.1')
    expect(r.status).toBe(200)
    expect(JSON.parse(r.body).activeMs).toBe(70 * MIN)
  })

  it('listen(0) enforces the Host allowlist', async () => {
    expect((await get(fullPort, '/api/worklog/status.json', 'evil.example')).status).toBe(403)
  })

  it('existing /api/tracker.json still 200', async () => {
    const r = await get(fullPort, '/api/tracker.json?period=today')
    expect(r.status).toBe(200)
    expect(String(r.headers['content-type'])).toContain('application/json')
    const parsed = JSON.parse(r.body)
    expect(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)).toBe(true)
  }, 120_000)

  it('the recorder is live: the fixture transcripts were read through the wrapped fs', () => {
    expect(fsAccess.paths.some((p) => isInside(p, FIXTURE_CLAUDE_DIR))).toBe(true)
  })

  it('no fs path outside the temp dirs and fixtures was touched, and the real HOME was never read', () => {
    const allowed = [...made, ...fixtureTmpRoots, resolve(__dirname, '../__fixtures__/worklog')]
    expect(outsideRoots(fsAccess.paths, allowed)).toEqual([])
    // The checkout may itself live under the real HOME, so only allowed roots are exempt.
    if (fsAccess.realHome) {
      expect(fsAccess.paths.filter((p) => isInside(p, fsAccess.realHome) && !allowed.some((a) => isInside(p, a)))).toEqual([])
    }
  })

  it('every provider/timeline data-path env override points inside a temp dir, never a caller-supplied path', () => {
    for (const k of DATA_PATH_ENV_KEYS) {
      const v = process.env[k]
      expect(v, k).toBeDefined()
      expect(made.some((d) => isInside(v as string, d)), `${k}=${v}`).toBe(true)
    }
  })

  it('server.ts stays under the 500-line cap', () => {
    const lines = readFileSync(join(__dirname, 'server.ts'), 'utf8').split('\n').length
    expect(lines).toBeLessThan(500)
  })
})

describe('server shutdown', () => {
  it('closing the server closes the work log service so no background pass or save outlives it', async () => {
    const closed = vi.fn()
    const real = createWorklogService(fixtureDeps())
    setWorklogServiceForTest({ ...real, close: () => { closed(); real.close() } })
    const l = await listen(0)
    await new Promise<void>((r) => l.server.close(() => r()))
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1))
    setWorklogServiceForTest(null)
  })
})

describe('no route spec spawns a recap CLI', () => {
  it('the throwing default recapExec of fixtureDeps was never hit across this file', () => {
    expect(unexpectedRecapCalls).toEqual([])
  })
})
