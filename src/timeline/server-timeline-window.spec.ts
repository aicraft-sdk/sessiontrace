import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import { createServer } from './server.js'
import { SessionScanner, TimelineTooLargeError, parseTimelineQuery } from './session-scan.js'
import type { TimelineEvent } from './types.js'

let root: string
let server: Server | null = null
const saved = { cfg: process.env['CLAUDE_CONFIG_DIR'], live: process.env['TOKENTRACKER_TIMELINE_DIR'] }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ss-window-'))
  mkdirSync(join(root, 'live'))
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['TOKENTRACKER_TIMELINE_DIR'] = join(root, 'live')
})
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>((r) => server!.close(() => r())); server = null }
  for (const [k, v] of [['CLAUDE_CONFIG_DIR', saved.cfg], ['TOKENTRACKER_TIMELINE_DIR', saved.live]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  rmSync(root, { recursive: true, force: true })
})

const prompt = (ts: string, sid: string, text: string) => ({ type: 'user', timestamp: ts, sessionId: sid, message: { role: 'user', content: text } })

function put(rel: string, lines: object[], mtime?: Date): void {
  const file = join(root, 'claude', 'projects', rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  if (mtime) utimesSync(file, mtime, mtime)
}

const OLD = '2026-01-01T00:00:00.000Z'
const hourAgo = (): string => new Date(Date.now() - 3600_000).toISOString()

function fixture(): void {
  put('-Users-o-old/old1.jsonl', [prompt(OLD, 'old1', 'ancient')], new Date(OLD))
  // a recently touched file that still carries an old event: the line filter, not only the mtime skip, must drop it
  put('-Users-o-new/new1.jsonl', [prompt('2026-01-01T00:00:05.000Z', 'new1', 'old line'), prompt(hourAgo(), 'new1', 'fresh line')])
}

async function start(scanner?: Pick<SessionScanner, 'summaries' | 'timeline'>): Promise<string> {
  server = scanner ? createServer({ scanner }) : createServer()
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}
async function getJson(url: string): Promise<{ status: number; body: any; type: string | null }> {
  const r = await fetch(url)
  return { status: r.status, body: await r.json(), type: r.headers.get('content-type') }
}
const prompts = (events: TimelineEvent[]): string[] => events.map((e) => e.prompt ?? '').sort()

describe('timeline.json default window', () => {
  it('excludes events older than the default 24 hour window (old file skipped, old line in a fresh file dropped)', async () => {
    fixture()
    const base = await start()
    const r = await getJson(`${base}/api/timeline.json`)
    expect(r.status).toBe(200)
    expect(prompts(r.body)).toEqual(['fresh line'])
  })

  it('?all=1 returns the whole history', async () => {
    fixture()
    const base = await start()
    const r = await getJson(`${base}/api/timeline.json?all=1`)
    expect(prompts(r.body)).toEqual(['ancient', 'fresh line', 'old line'])
  })

  it('?session= still finds a session that is older than the window', async () => {
    fixture()
    const base = await start()
    const r = await getJson(`${base}/api/timeline.json?session=old1`)
    expect(r.status).toBe(200)
    expect(prompts(r.body)).toEqual(['ancient'])
  })

  it('explicit ?since=/?until= override the default window, and /events.json behaves the same', async () => {
    fixture()
    const base = await start()
    const r = await getJson(`${base}/events.json?since=2025-12-31T00:00:00Z&until=2026-01-02T00:00:00Z`)
    expect(prompts(r.body)).toEqual(['ancient', 'old line'])
    expect(prompts((await getJson(`${base}/events.json`)).body)).toEqual(['fresh line'])
  })

  it('an unparsable ?since= is a 400 JSON error', async () => {
    fixture()
    const base = await start()
    const r = await getJson(`${base}/api/timeline.json?since=yesterday-ish`)
    expect(r.status).toBe(400)
    expect(r.body).toEqual({ error: 'since must be an ISO 8601 timestamp' })
  })

  it('sessions.json is not windowed: it lists the old session too', async () => {
    fixture()
    const base = await start()
    const r = await getJson(`${base}/api/sessions.json`)
    expect(r.status).toBe(200)
    expect(r.body.map((s: { sessionId: string }) => s.sessionId).sort()).toEqual(['new1', 'old1'])
  })
})

describe('parseTimelineQuery', () => {
  const NOW = Date.parse('2026-10-06T12:00:00.000Z')
  const q = (qs: string) => parseTimelineQuery(new URL(`http://x/api/timeline.json${qs}`), NOW)

  it('defaults to the 24 hours before now (about 25 MB of JSON per day on a heavy install, 7 days exceeds the response cap)', () => {
    expect(q('')).toEqual({ since: '2026-10-05T12:00:00.000Z' })
  })
  it('defaults to the 24 hours before ?until= when only until is given', () => {
    expect(q('?until=2026-09-01T00:00:00Z')).toEqual({ since: '2026-08-31T00:00:00.000Z', until: '2026-09-01T00:00:00.000Z' })
  })
  it('adds no window for ?all=1, ?since= or ?session=', () => {
    expect(q('?all=1')).toEqual({})
    expect(q('?since=2026-01-01T00:00:00Z')).toEqual({ since: '2026-01-01T00:00:00.000Z' })
    expect(q('?session=abc')).toEqual({ session: 'abc' })
  })
  it('rejects an unparsable until', () => {
    expect(q('?until=nope')).toEqual({ error: 'until must be an ISO 8601 timestamp' })
  })
})

describe('request handlers never die from a load failure', () => {
  it('returns 500 JSON when the sessions loader throws', async () => {
    const base = await start({ summaries: async () => { throw new Error('boom') }, timeline: async () => [] })
    const r = await getJson(`${base}/api/sessions.json`)
    expect(r.status).toBe(500)
    expect(r.type).toContain('application/json')
    expect(r.body).toEqual({ error: 'failed to load the sessions', code: 'sessions_load_failed' }) // M5: generic body, detail only on stderr
    // the process is still serving
    expect((await fetch(`${base}/`)).status).toBe(200)
  })

  it('returns 500 JSON when the timeline loader throws', async () => {
    const base = await start({ summaries: async () => [], timeline: async () => { throw new Error('kaput') } })
    const r = await getJson(`${base}/api/timeline.json`)
    expect(r.status).toBe(500)
    expect(r.body).toEqual({ error: 'failed to load the timeline', code: 'timeline_load_failed' })
  })

  it('returns 503 JSON naming the cap when the load would be oversized', async () => {
    const tiny = new SessionScanner({ maxTimelineBytes: 10 })
    fixture()
    const base = await start(tiny)
    const r = await getJson(`${base}/api/timeline.json?all=1`)
    expect(r.status).toBe(503)
    expect(r.body.code).toBe('timeline_too_large')
    expect(r.body.error).toContain('narrow it')
    expect(new TimelineTooLargeError(1048576).message).toContain('1 MiB')
  })
})
