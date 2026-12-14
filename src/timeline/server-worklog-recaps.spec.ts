import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { fixtureDeps, fixtureTmpRoots, FIXTURE_CLAUDE_DIR, DATA_PATH_ENV_KEYS, isolateDataPathEnv, unexpectedRecapCalls } from '../__fixtures__/worklog/fixture-deps.js'
import { isInside, outsideRoots } from '../__fixtures__/worklog/fs-recorder.js'
import type { RecapExec } from '../worklog/recap-cli.js'
import type { WorklogService } from '../worklog/service.js'

// Every fs path touched while this spec runs is recorded (decoy HOME, no real user data).
const fsAccess = vi.hoisted(() => ({ paths: [] as string[], realHome: process.env['HOME'] ?? '' }))
vi.mock('fs', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs')>(), fsAccess.paths))
vi.mock('fs/promises', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs/promises')>(), fsAccess.paths))

// Recap triggering is behind rejectReason(): a refused request must never start a run
// (runs spend the user's subscription quota).

const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_RECAP_CLI', 'TZ', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let server: Server
let port = 0
let svc: WorklogService
let handle: typeof import('./server-worklog.js').handleWorklog
const calls: string[] = []

const exec: RecapExec = (file, _args, _opts, cb) => {
  calls.push(file)
  setImmediate(() => cb(null, 'Fixed the login flow.', ''))
  return undefined
}

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

function get(path: string, host: string, extra: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolveReq, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { host, ...extra } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => { body += c })
      res.on('end', () => resolveReq({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

const mkTmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['TZ'] = 'Europe/Madrid'
  process.env['HOME'] = mkTmp('tt-wlr-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-wlr-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-wlr-config-')
  process.env['CLAUDE_CONFIG_DIR'] = FIXTURE_CLAUDE_DIR
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-wlr-log-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)
  const { createWorklogService } = await import('../worklog/service.js')
  ;({ handleWorklog: handle } = await import('./server-worklog.js'))
  svc = createWorklogService(fixtureDeps({ recapCli: 'claude', recapExec: exec, recapCwd: join(mkTmp('tt-wlr-rcwd-'), 'cwd') }))
  await svc.status()
  await svc.settled()
  server = createHttpServer((req, res) => {
    void handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), () => Promise.resolve(svc)).then((handled) => {
      if (!handled) { res.writeHead(404); res.end('unhandled') }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  svc.close()
  await new Promise<void>((r) => server.close(() => r()))
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

const DAY = '/api/worklog/day.json?date=2026-09-30'
const WEEK = '/api/worklog/week.json?start=2026-09-28'
const LOCAL = '127.0.0.1:7878'

describe('recap routes: refused requests never start a run', () => {
  const refused: Array<[string, string, Record<string, string>]> = [
    ['non-loopback Host', 'evil.example', {}],
    ['LAN Host', '192.168.1.5:7878', {}],
    ['cross-site Origin', LOCAL, { origin: 'https://evil.example' }],
    ['Sec-Fetch-Site: cross-site', LOCAL, { 'sec-fetch-site': 'cross-site' }],
    ['same-site without an Origin', LOCAL, { 'sec-fetch-site': 'same-site' }],
  ]
  for (const route of [DAY, WEEK]) {
    for (const [name, host, extra] of refused) {
      it(`${name} on ${route.split('?')[0]!.split('/').pop()} is 403 and the runner is not called`, async () => {
        const before = calls.length
        const r = await get(route, host, extra)
        expect(r.status).toBe(403)
        expect(r.headers['access-control-allow-origin']).toBeUndefined()
        await svc.settled()
        expect(calls.length).toBe(before)
      })
    }
  }

  it('insights.json and status.json requests never start a run either', async () => {
    const before = calls.length
    expect((await get('/api/worklog/insights.json?range=30', LOCAL)).status).toBe(200)
    expect((await get('/api/worklog/status.json', LOCAL)).status).toBe(200)
    await svc.settled()
    expect(calls.length).toBe(before)
  })
})

describe('recap routes: week.json is read-only', () => {
  it('an allowed week.json starts no run and its past row is unavailable with titles (nothing for the page to poll)', async () => {
    const before = calls.length
    const r = await get(WEEK, LOCAL)
    expect(r.status).toBe(200)
    await svc.settled()
    expect(calls.length).toBe(before)
    const row = (JSON.parse(r.body) as { days: Array<{ date: string; recap: { status: string; titles?: string[] } }> }).days.find((d) => d.date === '2026-09-30')!
    expect(row.recap).toMatchObject({ status: 'unavailable', titles: ['Fix login'] })
  })
})

describe('recap routes: an allowed request starts one run, pending then ready', () => {
  it('first poll is pending, the next is ready, today is none, and the response has no CORS header', async () => {
    expect(calls).toEqual([])
    const first = await get(DAY, LOCAL)
    expect(first.status).toBe(200)
    expect(first.headers['access-control-allow-origin']).toBeUndefined()
    const a1 = (JSON.parse(first.body).projects as Array<{ project: { key: string }; recap: unknown }>).find((p) => p.project.key === '/fx/proj-a')!
    expect(a1.recap).toEqual({ status: 'pending' })
    await svc.settled()
    const second = JSON.parse((await get(DAY, LOCAL)).body) as { projects: Array<{ project: { key: string }; recap: unknown }> }
    expect(second.projects.find((p) => p.project.key === '/fx/proj-a')!.recap).toEqual({ status: 'ready', text: 'Fixed the login flow.', cli: 'claude' })
    expect(calls).toEqual(['claude'])
    const week = JSON.parse((await get(WEEK, LOCAL)).body) as { days: Array<{ date: string; recap: unknown }> }
    expect(week.days.find((d) => d.date === '2026-09-30')!.recap).toMatchObject({ status: 'ready', text: 'Fixed the login flow.' })
    expect(calls).toEqual(['claude'])
  })
})

describe('no route spec spawns a recap CLI', () => {
  it('the throwing default recapExec of fixtureDeps was never hit in this file', () => {
    expect(unexpectedRecapCalls).toEqual([])
  })
})

describe('decoy HOME: a recap run touches only temp dirs and fixtures', () => {
  it('the recorder is live and no fs path outside them, nor the real HOME, was touched', () => {
    const allowed = [...made, ...fixtureTmpRoots, resolve(dirname(fileURLToPath(import.meta.url)), '../__fixtures__/worklog')]
    // The run happened: its neutral cwd was created and the cache holds the recap store.
    expect(fsAccess.paths.some((p) => p.includes('tt-wlr-rcwd-'))).toBe(true)
    expect(fsAccess.paths.some((p) => p.endsWith('worklog-recaps-v1.json'))).toBe(true)
    expect(outsideRoots(fsAccess.paths, allowed)).toEqual([])
    if (fsAccess.realHome) {
      expect(fsAccess.paths.filter((p) => isInside(p, fsAccess.realHome) && !allowed.some((a) => isInside(p, a)))).toEqual([])
    }
  })
})
