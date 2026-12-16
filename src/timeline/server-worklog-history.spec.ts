import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { handleWorklog, MAX_HIDDEN_KEYS, MAX_HIDDEN_KEY_CHARS } from './server-worklog.js'
import { createWorklogService, type WorklogService } from '../worklog/service.js'
import { isSqliteAvailable } from '../sqlite.js'
import { fixtureDeps, fixtureTmpRoots, FIXTURE_CLAUDE_DIR, DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { outsideRoots } from '../__fixtures__/worklog/fs-recorder.js'

// Task 5.2: week.json and insights.json through the handler, on fixture data only.
// Every fs path any source module touches is recorded, so "no real user data" is asserted.
const opened = vi.hoisted(() => [] as string[])
vi.mock('../sqlite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sqlite.js')>()
  return { ...real, openDatabase: (p: string) => { opened.push(p); return real.openDatabase(p) } }
})
const fsAccess = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('fs', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs')>(), fsAccess.paths))
vi.mock('fs/promises', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs/promises')>(), fsAccess.paths))

const MIN = 60_000
// Env isolation block (plan Task 2.6 seam 3): any default path that slips past the injected service resolves into empty temp dirs.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_RECAP_CLI', 'TZ', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let server: Server
let port = 0
let svc: WorklogService

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }
function req(path: string, opts: { method?: string; host?: string } = {}): Promise<Res> {
  return new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { host: opts.host ?? '127.0.0.1' } }, (x) => {
      let body = ''
      x.setEncoding('utf8')
      x.on('data', (c: string) => { body += c })
      x.on('end', () => res({ status: x.statusCode ?? 0, headers: x.headers, body }))
    })
    r.on('error', rej)
    r.end()
  })
}
const json = async (path: string) => JSON.parse((await req(path)).body)

const ms = (h: number, m: number) => new Date(2026, 8, 30, h, m).getTime()
const iso = (h: number, m: number) => new Date(2026, 8, 30, h, m).toISOString()

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['TZ'] = 'Europe/Madrid'
  process.env['HOME'] = mkTmp('tt-wlh-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-wlh-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-wlh-config-')
  process.env['CLAUDE_CONFIG_DIR'] = FIXTURE_CLAUDE_DIR
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-wlh-log-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)
  const dir = mkTmp('tt-wlh-cursor-')
  const stateDb = join(dir, 'state.vscdb')
  const trackingDb = join(dir, 'ai-tracking', 'ai-code-tracking.db')
  if (isSqliteAvailable()) {
    buildStateDb(stateDb, [
      { id: 'c-route', createdAt: ms(11, 0), lastUpdatedAt: ms(11, 30), name: 'Route chat', fsPath: '/fx/proj-a', bubbles: [iso(11, 0), iso(11, 30)] },
      { id: 'c-loose', createdAt: ms(15, 0), lastUpdatedAt: ms(15, 5), name: 'Loose chat', bubbles: [iso(15, 0)] },
    ])
    buildTrackingDb(trackingDb, [])
  }
  svc = createWorklogService(fixtureDeps({ cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: dir }))
  await svc.status()
  await svc.settled()
  server = createHttpServer((rq, rs) => {
    void handleWorklog(rq, rs, new URL(rq.url ?? '/', 'http://127.0.0.1'), () => Promise.resolve(svc)).then((handled) => {
      if (!handled) { rs.writeHead(404); rs.end('unhandled') }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  svc.close()
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

describe('GET /api/worklog/week.json', () => {
  it('defaults to the current week and returns exactly 7 days with the fixture day', async () => {
    const w = await json('/api/worklog/week.json')
    expect(w.start).toBe('2026-09-28')
    expect(w.end).toBe('2026-10-04')
    expect(w.days).toHaveLength(7)
    expect(w.days[2]).toMatchObject({ date: '2026-09-30' })
    expect(w.partial).toBe(false)
    expect(w.timeZone).toBe('Europe/Madrid')
  })

  it('start normalizes any date of the week to Monday, and week.json agrees with day.json', async () => {
    const w = await json('/api/worklog/week.json?start=2026-10-02')
    expect(w.start).toBe('2026-09-28')
    const day = await json('/api/worklog/day.json?date=2026-09-30')
    expect(w.days[2].activeMs).toBe(day.activeMs)
    expect(w.days[2].wallActiveMs).toBe(day.wallActiveMs)
    expect(w.days[2].activeMs).toBeGreaterThanOrEqual(70 * MIN)
  })

  it('a bad or repeated start is a 400 with a generic message', async () => {
    for (const bad of ['2026-13-01', 'abc', '', '2026-9-1', '2026-09-28&start=2026-09-29']) {
      const r = await req(`/api/worklog/week.json?start=${bad}`)
      expect(r.status, bad).toBe(400)
      expect(JSON.parse(r.body)).toEqual({ error: 'start must be a single valid YYYY-MM-DD' })
    }
  })

  it('hidden project excluded from week totals (repeated hidden= params, keys may contain commas)', async () => {
    const all = await json('/api/worklog/week.json?start=2026-09-28')
    const hid = await json('/api/worklog/week.json?start=2026-09-28&hidden=%2Ffx%2Fproj-b&hidden=a%2Cb')
    expect(all.totals.map((t: { project: { key: string } }) => t.project.key)).toContain('/fx/proj-b')
    expect(hid.totals.map((t: { project: { key: string } }) => t.project.key)).not.toContain('/fx/proj-b')
    expect(hid.hiddenCount).toBe(1)
    expect(hid.activeMs).toBeLessThan(all.activeMs)
  })

  it('the hidden caps and includeUnattributed are validated like day.json', async () => {
    const tooMany = Array.from({ length: MAX_HIDDEN_KEYS + 1 }, (_, i) => `hidden=k${i}`).join('&')
    expect((await req(`/api/worklog/week.json?${tooMany}`)).status).toBe(400)
    expect((await req(`/api/worklog/insights.json?hidden=${'x'.repeat(MAX_HIDDEN_KEY_CHARS + 1)}`)).status).toBe(400)
    for (const path of ['week.json', 'insights.json']) {
      const r = await req(`/api/worklog/${path}?includeUnattributed=2`)
      expect(r.status, path).toBe(400)
      expect(JSON.parse(r.body)).toEqual({ error: 'includeUnattributed must be 0 or 1' })
    }
  })

  it.skipIf(!isSqliteAvailable())('Cursor chats appear in the week; the no-workspace project stays out until asked, counted separately', async () => {
    const w = await json('/api/worklog/week.json?start=2026-09-28')
    const keys = w.totals.map((t: { project: { key: string } }) => t.project.key)
    expect(keys).not.toContain('cursor:no-workspace')
    expect(w.unattributedCount).toBe(1)
    expect(w.hiddenCount).toBe(0)
    const shown = await json('/api/worklog/week.json?start=2026-09-28&includeUnattributed=1')
    expect(shown.totals.map((t: { project: { key: string } }) => t.project.key)).toContain('cursor:no-workspace')
    expect(shown.unattributedCount).toBe(1)
    expect(shown.shipped.map((t: { id: string }) => t.id)).toContain('cursor:c-route')
  })
})

describe('GET /api/worklog/insights.json', () => {
  it('defaults to range 30 and has the heatmap, shares and wall-clock total', async () => {
    const ins = await json('/api/worklog/insights.json')
    expect(ins.range).toBe('30')
    expect(ins.heatmap).toHaveLength(182)
    expect(ins.heatmap[181].date).toBe('2026-10-01')
    expect(ins.to).toBe('2026-10-01')
    expect(ins.byProject.reduce((a: number, p: { share: number }) => a + p.share, 0)).toBeCloseTo(1, 9)
    expect(ins.byProject.map((p: { project: { key: string } }) => p.project.key)).toContain('/fx/proj-a')
    expect(ins.totalActiveMs).toBeGreaterThanOrEqual(ins.wallActiveMs)
  })

  it('accepts 7, 30, month, 90 and all; anything else is a 400', async () => {
    for (const r of ['7', '30', 'month', '90', 'all']) {
      const ins = await json(`/api/worklog/insights.json?range=${r}`)
      expect(ins.range).toBe(r)
    }
    for (const bad of ['1', 'abc', '', '030', 'ALL', '30&range=7']) {
      const r = await req(`/api/worklog/insights.json?range=${bad}`)
      expect(r.status, bad).toBe(400)
      expect(JSON.parse(r.body)).toEqual({ error: 'range must be one of 7, 30, month, 90, all' })
    }
  })

  it('project detail for a known key, none for an unknown one, 400 for an empty, repeated or oversized one', async () => {
    const ins = await json(`/api/worklog/insights.json?range=30&project=${encodeURIComponent('/fx/proj-b')}`)
    expect(ins.project.project.key).toBe('/fx/proj-b')
    expect(ins.project.daily).toHaveLength(30)
    expect(ins.project.tasks.map((t: { id: string }) => t.id)).toEqual(['claude:s2'])
    expect((await json('/api/worklog/insights.json?project=%2Fnope')).project).toBeUndefined()
    for (const bad of ['', 'a&project=b', 'x'.repeat(MAX_HIDDEN_KEY_CHARS + 1)]) {
      const r = await req(`/api/worklog/insights.json?project=${bad}`)
      expect(r.status, bad.slice(0, 10)).toBe(400)
      expect(JSON.parse(r.body)).toEqual({ error: `project must be given once and have 1 to ${MAX_HIDDEN_KEY_CHARS} characters` })
    }
  })

  it('a hidden project leaves the insights', async () => {
    const ins = await json('/api/worklog/insights.json?hidden=%2Ffx%2Fproj-a')
    expect(ins.byProject.map((p: { project: { key: string } }) => p.project.key)).not.toContain('/fx/proj-a')
    expect(ins.hiddenCount).toBe(1)
  })
})

describe('week and insights share the loopback guard of the other routes', () => {
  it('private json: no ACAO, no-store; 403 for a foreign Host; 405 for a POST', async () => {
    for (const path of ['week.json', 'insights.json']) {
      const ok = await req(`/api/worklog/${path}`)
      expect(ok.status).toBe(200)
      expect(ok.headers['access-control-allow-origin']).toBeUndefined()
      expect(ok.headers['cache-control']).toBe('no-store')
      expect((await req(`/api/worklog/${path}`, { host: 'evil.example' })).status).toBe(403)
      expect((await req(`/api/worklog/${path}`, { method: 'POST' })).status).toBe(405)
    }
  })

  it('never touched real user data', () => {
    expect(outsideRoots(fsAccess.paths, [...made, ...fixtureTmpRoots, resolve(__dirname, '../__fixtures__/worklog')])).toEqual([])
    expect(outsideRoots(opened, [...made, ...fixtureTmpRoots])).toEqual([])
  })
})
