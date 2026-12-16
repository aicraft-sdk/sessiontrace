import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { handleWorklog } from './server-worklog.js'
import { createWorklogService, type WorklogService } from '../worklog/service.js'
import { isSqliteAvailable } from '../sqlite.js'
import { fixtureDeps, fixtureTmpRoots, FIXTURE_CLAUDE_DIR, DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { outsideRoots } from '../__fixtures__/worklog/fs-recorder.js'

// Task 3.6: the Cursor routes run against fixture SQLite DBs only. openDatabase is
// an ESM named export (not spy-able), so the sqlite module is wrapped with a
// path-recording mock that keeps real behavior (the fixture DBs must still open),
// and every fs path touched is recorded like in server-worklog.spec.ts.
const opened = vi.hoisted(() => [] as string[])
vi.mock('../sqlite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sqlite.js')>()
  return { ...real, openDatabase: (p: string) => { opened.push(p); return real.openDatabase(p) } }
})
const fsAccess = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('fs', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs')>(), fsAccess.paths))
vi.mock('fs/promises', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs/promises')>(), fsAccess.paths))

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

function get(path: string): Promise<{ status: number; body: string }> {
  return new Promise((res, rej) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { host: '127.0.0.1' } }, (r) => {
      let body = ''
      r.setEncoding('utf8')
      r.on('data', (c: string) => { body += c })
      r.on('end', () => res({ status: r.statusCode ?? 0, body }))
    })
    req.on('error', rej)
    req.end()
  })
}

const iso = (h: number, m: number) => new Date(2026, 8, 30, h, m).toISOString()
const ms = (h: number, m: number) => new Date(2026, 8, 30, h, m).getTime()

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['TZ'] = 'Europe/Madrid'
  process.env['HOME'] = mkTmp('tt-wlc-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-wlc-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-wlc-config-')
  process.env['CLAUDE_CONFIG_DIR'] = FIXTURE_CLAUDE_DIR
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-wlc-log-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)

  const dir = mkTmp('tt-wlc-cursor-')
  const stateDb = join(dir, 'state.vscdb')
  const trackingDb = join(dir, 'ai-tracking', 'ai-code-tracking.db')
  buildStateDb(stateDb, [
    { id: 'c-route', createdAt: ms(11, 0), lastUpdatedAt: ms(11, 30), name: 'Route chat', fsPath: '/fx/proj-a', bubbles: [iso(11, 0), iso(11, 30)] },
    { id: 'c-loose', createdAt: ms(15, 0), lastUpdatedAt: ms(15, 5), name: 'Loose chat', bubbles: [iso(15, 0)] },
  ])
  buildTrackingDb(trackingDb, [])
  svc = createWorklogService(fixtureDeps({ cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: dir }))
  await svc.status()
  await svc.settled()
  server = createHttpServer((req, res) => {
    void handleWorklog(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), () => Promise.resolve(svc)).then((handled) => {
      if (!handled) { res.writeHead(404); res.end('unhandled') }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

describe.skipIf(!isSqliteAvailable())('Cursor source through the routes (fixture DBs only)', () => {
  it('route spec never opens the real Cursor DB', async () => {
    await get('/api/worklog/day.json?date=2026-09-30')
    await get('/api/worklog/status.json')
    await svc.settled()
    expect(opened.length).toBeGreaterThan(0)
    expect(outsideRoots(opened, [...made, ...fixtureTmpRoots])).toEqual([])
    expect(opened.some((p) => /Application Support[\\/]Cursor|[\\/]\.cursor[\\/]/.test(p))).toBe(false)
    expect(outsideRoots(fsAccess.paths, [...made, ...fixtureTmpRoots, resolve(__dirname, '../__fixtures__/worklog')])).toEqual([])
  })

  it('day.json lists the Cursor chat next to Claude and hides the no-workspace project until asked', async () => {
    const body = JSON.parse((await get('/api/worklog/day.json?date=2026-09-30')).body)
    const a = body.projects.find((p: { project: { key: string } }) => p.project.key === '/fx/proj-a')
    expect(a.tasks.map((t: { id: string; sources: string[] }) => [t.id, t.sources]).sort()).toEqual([['claude:s1', ['claude']], ['cursor:c-route', ['cursor']]])
    expect(body.projects.some((p: { project: { key: string } }) => p.project.key === 'cursor:no-workspace')).toBe(false)
    expect(body.hiddenCount).toBe(0) // the unattributed chats are reported separately, not as a hidden project
    expect(body.unattributedCount).toBe(1)
    expect(body.diagnostics.sources.cursor).toMatchObject({ found: true, sessions: 2 })
    const shown = JSON.parse((await get('/api/worklog/day.json?date=2026-09-30&includeUnattributed=1')).body)
    expect(shown.projects.map((p: { project: { key: string } }) => p.project.key)).toContain('cursor:no-workspace')
    expect(shown.hiddenCount).toBe(0)
    expect(shown.unattributedCount).toBe(1)
  })

  it('source= (the dashboard provider filter) keeps one tool\'s sessions on day, week and insights; anything else is a 400', async () => {
    const tasksOf = (b: { projects: { project: { key: string }; tasks: { id: string }[] }[] }) => b.projects.flatMap((p) => p.tasks.map((t) => t.id)).sort()
    const cursor = JSON.parse((await get('/api/worklog/day.json?date=2026-09-30&source=cursor')).body)
    expect(tasksOf(cursor)).toContain('cursor:c-route')
    expect(tasksOf(cursor).every((id) => id.startsWith('cursor:'))).toBe(true)
    const claude = JSON.parse((await get('/api/worklog/day.json?date=2026-09-30&source=claude')).body)
    expect(tasksOf(claude)).toContain('claude:s1')
    expect(tasksOf(claude).some((id) => id.startsWith('cursor:'))).toBe(false)
    const week = JSON.parse((await get('/api/worklog/week.json?start=2026-09-30&source=cursor')).body)
    const weekAll = JSON.parse((await get('/api/worklog/week.json?start=2026-09-30')).body)
    const weekMs = (b: { days: { activeMs: number }[] }) => b.days.reduce((n, d) => n + d.activeMs, 0)
    expect(weekMs(week)).toBeGreaterThan(0)
    expect(weekMs(week)).toBeLessThan(weekMs(weekAll))
    // A filtered request never leaks into the unfiltered memo (and back).
    expect(tasksOf(JSON.parse((await get('/api/worklog/day.json?date=2026-09-30')).body))).toEqual(expect.arrayContaining(['claude:s1', 'cursor:c-route']))
    for (const bad of ['source=all', 'source=report', 'source=', 'source=cursor&source=claude']) {
      const r = await get('/api/worklog/day.json?date=2026-09-30&' + bad)
      expect(r.status, bad).toBe(400)
      expect(JSON.parse(r.body)).toEqual({ error: 'source must be claude or cursor' })
    }
    expect((await get('/api/worklog/insights.json?range=month&source=claude')).status).toBe(200)
  })

  it('includeUnattributed accepts only 0, 1 or absent; anything else is a 400 with a generic message', async () => {
    for (const bad of ['2', 'true', '', 'yes', '1&includeUnattributed=0']) {
      const r = await get(`/api/worklog/day.json?date=2026-09-30&includeUnattributed=${bad}`)
      expect(r.status, bad).toBe(400)
      expect(JSON.parse(r.body)).toEqual({ error: 'includeUnattributed must be 0 or 1' })
    }
    const off = await get('/api/worklog/day.json?date=2026-09-30&includeUnattributed=0')
    expect(off.status).toBe(200)
    expect(JSON.parse(off.body).projects.some((p: { project: { key: string } }) => p.project.key === 'cursor:no-workspace')).toBe(false)
    expect((await get('/api/worklog/status.json?includeUnattributed=banana')).status).toBe(200) // only day.json looks at it
  })

  it('status.json carries the change stamp, source availability, indexing and the report log', async () => {
    const body = JSON.parse((await get('/api/worklog/status.json')).body)
    expect(body.stamp).toMatch(/^\d+:\d+:\d+:\d+@[\d.]+:true:0:0:0:100:0:0:\d+$/)
    expect(body.sources.claude.found).toBe(true)
    expect(body.sources.cursor.found).toBe(true)
    expect(body.sources.report.found).toBe(false)
    expect(body.indexing).toEqual({ done: true, percent: 100 })
    expect(body.reportLog.exists).toBe(false)
    expect(typeof body.reportLog.path).toBe('string')
  })

  it('every provider/timeline data-path env override points inside a temp dir', () => {
    for (const k of DATA_PATH_ENV_KEYS) {
      expect(made.some((d) => (process.env[k] as string).startsWith(d)), `${k}=${process.env[k]}`).toBe(true)
    }
  })
})
