import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleWorklog } from './server-worklog.js'
import { createWorklogService, type WorklogService } from '../worklog/service.js'
import { fixtureDeps, fixtureTmpRoots, FIXTURE_CLAUDE_DIR, DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'
import { makeSparseFile, SPARSE_SKIP_MESSAGE } from '../__fixtures__/worklog/sparse.js'

// A 513 MiB report log through the routes: status.json and day.json answer 200 with a diagnostic
// (Node 22 would throw a code-less RangeError from readFile) and the passive Claude data is intact.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_RECAP_CLI', 'TZ', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let server: Server
let port = 0
let svc: WorklogService
let sparse = false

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

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['TZ'] = 'Europe/Madrid'
  process.env['HOME'] = mkTmp('tt-wlb-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-wlb-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-wlb-config-')
  process.env['CLAUDE_CONFIG_DIR'] = FIXTURE_CLAUDE_DIR
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-wlb-envlog-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)
  const logFile = join(mkTmp('tt-wlb-log-'), 'events.jsonl')
  sparse = makeSparseFile(logFile, 513 * 1024 * 1024)
  if (!sparse) console.warn(SPARSE_SKIP_MESSAGE)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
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
  // Nothing may stop the directory removal: a failed beforeAll leaves svc and server unset.
  try {
    svc?.close()
    if (server?.listening) await new Promise<void>((r) => server.close(() => r()))
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
  }
})

const REASON = 'report log is too large to read (513.0 MiB; limit 64 MiB)'

describe('giant report log through the routes', () => {
  it('day.json is 200 with the size diagnostic and the passive Claude tasks intact', async () => {
    if (!sparse) return
    const r = await get('/api/worklog/day.json?date=2026-09-30')
    expect(r.status).toBe(200)
    const body = JSON.parse(r.body)
    expect(body.diagnostics.sources.report).toEqual({ found: false, reason: REASON })
    expect(body.projects[0].tasks.map((t: { kind: string }) => t.kind)).toEqual(['derived'])
  })

  it('status.json is 200 with the size diagnostic', async () => {
    if (!sparse) return
    const r = await get('/api/worklog/status.json')
    expect(r.status).toBe(200)
    expect(JSON.parse(r.body).sources.report).toEqual({ found: false, reason: REASON })
  })
})
