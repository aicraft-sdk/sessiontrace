import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, statSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { handleWorklog } from './server-worklog.js'
import { createWorklogService, type WorklogService } from '../worklog/service.js'
import { appendEvent, type NewEvent } from '../worklog/store.js'
import { fixtureDeps, fixtureTmpRoots, FIXTURE_CLAUDE_DIR, DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'
import { outsideRoots } from '../__fixtures__/worklog/fs-recorder.js'

// Report log through the routes: the service reads a temp events.jsonl written by
// the test via appendEvent, never the default ~/.config/sessiontrace/worklog/events.jsonl.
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
let logFile = ''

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
const ev = (over: Partial<NewEvent>): NewEvent => ({
  taskID: 'task_route_1', timestamp: iso(9, 5), kind: 'task.started', project: { name: 'proj-a', path: '/fx/proj-a' }, taskTitle: 'Plan the work log', source: { tool: 'claude' }, ...over,
})

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['TZ'] = 'Europe/Madrid'
  process.env['HOME'] = mkTmp('tt-wlr-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-wlr-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-wlr-config-')
  process.env['CLAUDE_CONFIG_DIR'] = FIXTURE_CLAUDE_DIR
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-wlr-envlog-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)

  logFile = join(mkTmp('tt-wlr-log-'), 'events.jsonl')
  svc = createWorklogService(fixtureDeps({ reportLogFile: logFile }))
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
  svc.close()
  await new Promise<void>((r) => server.close(() => r()))
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

describe('report log through the routes (temp log only)', () => {
  it('without a log file the report source is not found and day.json is the derived day', async () => {
    const body = JSON.parse((await get('/api/worklog/day.json?date=2026-09-30')).body)
    expect(body.diagnostics.sources.report).toEqual({ found: false, reason: 'no report log yet (agents add entries with the sessiontrace log command)' })
    expect(body.diagnostics.logProblems).toEqual([])
    expect(body.projects[0].tasks.map((t: { kind: string }) => t.kind)).toEqual(['derived'])
  })

  it('reported task overrides derived in day.json', async () => {
    const before = JSON.parse((await get('/api/worklog/status.json')).body)
    await appendEvent(logFile, ev({ summary: 'kickoff' }))
    await appendEvent(logFile, ev({ kind: 'task.reported', timestamp: iso(9, 25), summary: 'wired the store' }))
    const body = JSON.parse((await get('/api/worklog/day.json?date=2026-09-30')).body)
    const a = body.projects.find((p: { project: { key: string } }) => p.project.key === '/fx/proj-a')
    expect(a.tasks).toHaveLength(1)
    expect(a.tasks[0]).toMatchObject({
      kind: 'reported', title: 'Plan the work log', titleKind: 'report', summary: 'wired the store', summaries: ['kickoff', 'wired the store'],
      attributed: ['claude:s1'],
    })
    expect(a.tasks[0].sources[0]).toBe('report')
    // Fixture "now" is 2026-10-01 10:00, more than 24 h after the start, so the task is Done (Decision 6).
    expect(a.tasks[0].status).toBe('Done')
    // Both report minutes sit inside the Claude session: active time is unchanged and the Claude title is gone.
    expect(a.activeMs).toBe(55 * 60_000)
    expect(JSON.stringify(body)).not.toContain('Fix login')
    expect(body.projects.find((p: { project: { key: string } }) => p.project.key === '/fx/proj-b').tasks[0]).toMatchObject({ kind: 'derived', id: 'claude:s2' })
    expect(body.diagnostics.sources.report).toEqual({ found: true, sessions: 1, lastEventAt: iso(9, 25) })
    // The status stamp followed the append, so the browser reloads.
    const after = JSON.parse((await get('/api/worklog/status.json')).body)
    expect(after.stamp).not.toBe(before.stamp)
    expect(after.sources.report).toEqual({ found: true, lastEventAt: iso(9, 25) })
    expect(after.reportLog).toEqual({ path: logFile, exists: true, lastEventAt: iso(9, 25) })
  })

  it('a corrupt middle line and a partial tail are survived and surfaced', async () => {
    appendFileSync(logFile, 'garbage line\n')
    await appendEvent(logFile, ev({ kind: 'task.reported', timestamp: iso(9, 40), summary: 'after the corrupt line' }))
    appendFileSync(logFile, '{"schemaVersion":1,"id":"half"')
    const r = await get('/api/worklog/day.json?date=2026-09-30')
    expect(r.status).toBe(200)
    const body = JSON.parse(r.body)
    expect(body.diagnostics.logProblems).toEqual([{ line: 3, reason: 'malformed' }])
    expect(body.diagnostics.sources.report.notes).toEqual(['1 malformed line in the report log was skipped', 'a partial last line in the report log was ignored'])
    expect(body.projects[0].tasks[0].summary).toBe('after the corrupt line')
  })

  it('the server never writes to the report log', async () => {
    const before = statSync(logFile)
    await get('/api/worklog/day.json?date=2026-09-30')
    await get('/api/worklog/status.json')
    const after = statSync(logFile)
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs])
  })

  it('no fs path outside the temp dirs and fixtures was touched', () => {
    expect(outsideRoots(fsAccess.paths, [...made, ...fixtureTmpRoots, resolve(__dirname, '../__fixtures__/worklog')])).toEqual([])
  })
})
