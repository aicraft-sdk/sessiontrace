import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSqliteAvailable } from '../sqlite.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { fixtureDeps, FIXTURE_CLAUDE_DIR } from '../__fixtures__/worklog/fixture-deps.js'
import { outsideRoots } from '../__fixtures__/worklog/fs-recorder.js'
import type { WorklogDeps } from './deps.js'
import { readClaudeFile } from './sources/claude.js'
import { createSourceCollector as createCollector, type CollectorOptions, type SourceCollector } from './service-sources.js'

// Task 3.6: record every opened DB path and SQL statement, keep real behavior.
const opened = vi.hoisted(() => [] as string[])
const queries = vi.hoisted(() => [] as string[])
vi.mock('../sqlite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sqlite.js')>()
  return {
    ...real,
    openDatabase: (p: string) => {
      opened.push(p)
      const db = real.openDatabase(p)
      return { query: (sql: string, params: unknown[] = []) => { queries.push(`${sql} ${JSON.stringify(params)}`); return db.query(sql, params) }, close: () => db.close() }
    },
  }
})

// Counts lstat/stat calls so the stamp can be shown not to stat every transcript.
const lstatCount = vi.hoisted(() => ({ n: 0 }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: ((...a: Parameters<typeof actual.lstat>) => { lstatCount.n++; return actual.lstat(...a) }) as typeof actual.lstat,
    stat: ((...a: Parameters<typeof actual.stat>) => { lstatCount.n++; return actual.stat(...a) }) as typeof actual.stat,
  }
})

const MIN = 60_000
const at = (h: number, m: number) => new Date(2026, 8, 30, h, m).getTime()
const DAY = { start: new Date(2026, 8, 30).getTime(), end: new Date(2026, 9, 1).getTime() }
const made: string[] = []
const collectors: SourceCollector[] = []
/** Every collector starts a background pass; tests wait for it so its queries never leak into the next test. */
function make(deps: WorklogDeps, o?: CollectorOptions): SourceCollector {
  const c = createCollector(deps, o)
  collectors.push(c)
  return c
}
let prevTz: string | undefined

beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => {
  opened.length = 0
  queries.length = 0
})
afterEach(async () => {
  await Promise.all(collectors.splice(0).map((c) => c.settled()))
})

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

/** A private copy of the Claude fixtures so tests may touch files. */
function claudeCopy(): string {
  const dir = tmp('tt-ss-claude-')
  cpSync(FIXTURE_CLAUDE_DIR, dir, { recursive: true })
  const old = new Date(2026, 0, 1)
  utimesSync(join(dir, 'projects', '-fx-proj-a', 'old.jsonl'), old, old)
  return dir
}

function cursorFixtures(): Pick<WorklogDeps, 'cursorStateDb' | 'cursorTrackingDb' | 'cursorBaseDir'> {
  const base = tmp('tt-ss-cursor-')
  const stateDb = join(base, 'state.vscdb')
  const trackingDb = join(base, 'ai-tracking', 'ai-code-tracking.db')
  const iso = (ms: number) => new Date(ms).toISOString()
  buildStateDb(stateDb, [
    { id: 'cmp-a', createdAt: at(11, 0), lastUpdatedAt: at(11, 30), name: 'Cursor refactor', fsPath: '/fx/proj-a', bubbles: [iso(at(11, 0)), iso(at(11, 30))] },
    { id: 'cmp-x', createdAt: at(15, 0), lastUpdatedAt: at(15, 5), name: 'Loose chat', bubbles: [iso(at(15, 0))] },
    { id: 'cmp-old', createdAt: at(1, 0) - 90 * 24 * 60 * MIN, lastUpdatedAt: at(1, 0) - 89 * 24 * 60 * MIN, name: 'Ancient', fsPath: '/fx/proj-b', bubbles: [iso(at(1, 0) - 90 * 24 * 60 * MIN)] },
  ])
  buildTrackingDb(trackingDb, [])
  return { cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base }
}

describe('service-sources: Claude collection and the persisted index', () => {
  it('collects the day exactly like the P2 service did', async () => {
    const c = make(fixtureDeps())
    const r = await c.collect(DAY)
    expect(r.sessions.map((s) => `${s.source}:${s.sessionId}`).sort()).toEqual(['claude:s1', 'claude:s2'])
    expect(r.sources.claude).toMatchObject({ found: true, sessions: 2 })
    expect(r.excluded).toBe(0)
  })

  it('unchanged file not re-read (same collector, then a fresh collector on the same cache dir)', async () => {
    const claudeDir = claudeCopy()
    const deps = fixtureDeps({ claudeDir })
    const read = vi.fn(readClaudeFile)
    const first = make(deps, { readClaude: read })
    await first.collect(DAY)
    await first.settled()
    const firstReads = read.mock.calls.length
    expect(firstReads).toBeGreaterThan(0)
    await first.collect(DAY)
    expect(read.mock.calls.length).toBe(firstReads)
    first.flush()

    const read2 = vi.fn(readClaudeFile)
    const second = make(deps, { readClaude: read2 })
    const r = await second.collect(DAY)
    await second.settled()
    expect(read2).not.toHaveBeenCalled()
    expect(r.sessions.map((s) => s.sessionId).sort()).toEqual(['s1', 's2'])
  })

  it('touched file re-read once', async () => {
    const claudeDir = claudeCopy()
    let clock = fixtureDeps().now()
    const deps = fixtureDeps({ claudeDir, now: () => clock })
    const read = vi.fn(readClaudeFile)
    const c = make(deps, { readClaude: read })
    await c.collect(DAY)
    await c.settled()
    read.mockClear()
    const file = join(claudeDir, 'projects', '-fx-proj-b', 's2.jsonl')
    appendFileSync(file, JSON.stringify({ type: 'user', timestamp: '2026-09-30T14:20:00+02:00', cwd: '/fx/proj-b', sessionId: 's2', message: { role: 'user', content: 'more' } }) + '\n')
    const later = new Date(Date.now() + 10_000)
    utimesSync(file, later, later)
    clock += 60_000 // directory listings are re-statted at most every 5 s on the injected clock
    const r = await c.collect(DAY)
    expect(read.mock.calls.map((a) => a[0]).filter((f) => f === file)).toHaveLength(1)
    expect(r.sessions.find((s) => s.sessionId === 's2')!.points.at(-1)).toBe(at(14, 20))
    clock += 60_000
    await c.collect(DAY)
    expect(read.mock.calls.map((a) => a[0]).filter((f) => f === file)).toHaveLength(1)
  })

  it('a cache dir that cannot be written never fails a request', async () => {
    const blocker = join(tmp('tt-ss-blocker-'), 'file')
    writeFileSync(blocker, 'not a directory')
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const c = make(fixtureDeps({ cacheDir: blocker }))
    const r = await c.collect(DAY)
    await c.settled()
    expect(() => c.flush()).not.toThrow()
    expect(r.sessions).toHaveLength(2)
    expect(err.mock.calls.some((a) => String(a[0]).includes('index cache could not be saved'))).toBe(true)
    err.mockRestore()
  })
})

describe.skipIf(!isSqliteAvailable())('service-sources: Cursor', () => {
  it('Cursor sessions join the day next to Claude, with sources and counts per source', async () => {
    const c = make(fixtureDeps(cursorFixtures()))
    const r = await c.collect(DAY)
    const cursor = r.sessions.filter((s) => s.source === 'cursor')
    expect(cursor.map((s) => [s.sessionId, s.project.key, s.title]).sort()).toEqual([
      ['cmp-a', '/fx/proj-a', 'Cursor refactor'],
      ['cmp-x', 'cursor:no-workspace', 'Loose chat'],
    ])
    expect(r.sources.cursor).toMatchObject({ found: true, sessions: 2 })
    expect(r.sources.claude).toMatchObject({ found: true, sessions: 2 })
  })

  it('composers outside the requested window are not read at all', async () => {
    const c = make(fixtureDeps(cursorFixtures()), { background: false })
    await c.collect(DAY)
    const bubbleQueries = queries.filter((q) => q.includes('bubbleId:'))
    expect(bubbleQueries.some((q) => q.includes('cmp-old'))).toBe(false)
    expect(bubbleQueries.some((q) => q.includes('cmp-a'))).toBe(true)
  })

  it('an indexed composer is not queried again by a fresh collector on the same cache dir', async () => {
    const deps = fixtureDeps(cursorFixtures())
    const first = make(deps)
    await first.collect(DAY)
    await first.settled()
    first.flush()
    queries.length = 0
    const second = make(deps)
    const r = await second.collect(DAY)
    await second.settled()
    expect(queries.filter((q) => q.includes('bubbleId:'))).toEqual([])
    expect(r.sessions.filter((s) => s.source === 'cursor')).toHaveLength(2)
  })

  it('a composer that was updated since it was indexed is re-read', async () => {
    const fx = cursorFixtures()
    const deps = fixtureDeps(fx)
    const first = make(deps)
    await first.collect(DAY)
    await first.settled()
    first.flush()
    rmSync(fx.cursorStateDb)
    const iso = (ms: number) => new Date(ms).toISOString()
    buildStateDb(fx.cursorStateDb, [
      { id: 'cmp-a', createdAt: at(11, 0), lastUpdatedAt: at(12, 40), name: 'Cursor refactor', fsPath: '/fx/proj-a', bubbles: [iso(at(11, 0)), iso(at(12, 40))] },
    ])
    queries.length = 0
    const second = make(deps)
    const r = await second.collect(DAY)
    expect(queries.filter((q) => q.includes('bubbleId:cmp-a:')).length).toBe(1)
    expect(r.sessions.find((s) => s.sessionId === 'cmp-a')!.points).toEqual([at(11, 0), at(12, 40)])
  })

  it('serves partial data with indexing.done=false until the background index finishes', async () => {
    const c = make(fixtureDeps(cursorFixtures()), { inlineBudgetMs: 0 })
    const partial = await c.collect(DAY)
    expect(partial.sessions.filter((s) => s.source === 'cursor')).toEqual([])
    expect(partial.indexing.done).toBe(false)
    expect(partial.indexing.percent).toBeLessThan(100)
    await c.settled()
    const full = await c.collect(DAY)
    expect(full.indexing).toEqual({ done: true, percent: 100 })
    expect(full.sessions.filter((s) => s.source === 'cursor')).toHaveLength(2)
  })

  it('orphan Cursor agent transcripts become sessions, known composers do not', async () => {
    const fx = cursorFixtures()
    const mk = (id: string) => {
      const dir = join(fx.cursorBaseDir, 'projects', 'fx-proj-a', 'agent-transcripts', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>Orphan work</user_query>' }] } }) + '\n')
      const t = new Date(2026, 8, 30, 16, 5)
      utimesSync(join(dir, `${id}.jsonl`), t, t)
    }
    mk('orphan-1')
    mk('cmp-a')
    const probe = { stat: (p: string) => (p === '/fx' || p === '/fx/proj-a' ? ('dir' as const) : null), readFile: () => null }
    const c = make(fixtureDeps({ ...fx, probe: { ...fixtureDeps().probe, stat: (p) => (probe.stat(p) ?? fixtureDeps().probe.stat(p)) } }))
    const r = await c.collect(DAY)
    const orphan = r.sessions.find((s) => s.sessionId === 'orphan-1')!
    expect(orphan).toMatchObject({ source: 'cursor', title: 'Orphan work', titleKind: 'first-prompt', points: [at(16, 5)] })
    expect(r.sessions.filter((s) => s.sessionId === 'cmp-a')).toHaveLength(1)
  })

  it('missing Cursor databases give found:false with a reason and never fail Claude', async () => {
    const c = make(fixtureDeps())
    const r = await c.collect(DAY)
    expect(r.sources.cursor.found).toBe(false)
    expect(r.sources.cursor.reason).toMatch(/not found/i)
    expect(r.sources.claude.found).toBe(true)
    const st = await c.status()
    expect(st.sources.cursor).toEqual(r.sources.cursor)
  })

  it('only opens the databases it was configured with', async () => {
    const fx = cursorFixtures()
    const c = make(fixtureDeps(fx))
    await c.collect(DAY)
    await c.settled()
    expect(opened.length).toBeGreaterThan(0)
    expect(outsideRoots(opened, [fx.cursorBaseDir])).toEqual([])
  })
})

describe('service-sources: status and change stamp', () => {
  it('report source and report log are stat-only and absent by default', async () => {
    const deps = fixtureDeps()
    const st = await make(deps).status()
    expect(st.sources.report.found).toBe(false)
    expect(st.sources.report.reason).not.toMatch(/not read in this build/i)
    expect(st.reportLog).toEqual({ path: deps.reportLogFile, exists: false })
    expect(st.sources.cursor.reason).not.toMatch(/not read in this build/i)
  })

  it('stamp changes when a fixture file is touched, and not otherwise', async () => {
    const claudeDir = claudeCopy()
    let clock = fixtureDeps().now()
    const deps = fixtureDeps({ claudeDir, now: () => clock })
    const c = make(deps)
    await c.collect(DAY)
    await c.settled()
    const a = (await c.status()).stamp
    clock += 60_000
    expect((await c.status()).stamp).toBe(a)
    const file = join(claudeDir, 'projects', '-fx-proj-a', 's1.jsonl')
    const t = new Date(Date.now() + 30_000)
    utimesSync(file, t, t)
    clock += 60_000 // listing is cached for 5 s on the injected clock
    const b = (await c.status()).stamp
    expect(b).not.toBe(a)
    expect(a).toMatch(/^\d+:\d+:\d+:\d+@[\d.]+:(true|false):\d+:\d+:\d+:\d+:\d+:[0-9a-z]+:\d+$/)
  })

  it('stamp reacts to a same-size report log rewrite within one millisecond (mtime at full precision)', async () => {
    const deps = fixtureDeps()
    const c = make(deps)
    await c.collect(DAY)
    await c.settled()
    writeFileSync(deps.reportLogFile, 'aaaa\n')
    const t0 = 1_760_000_000.1234
    utimesSync(deps.reportLogFile, t0, t0)
    const before = (await c.status()).stamp
    utimesSync(deps.reportLogFile, t0 + 0.0005, t0 + 0.0005)
    const after = (await c.status()).stamp
    expect(after).not.toBe(before)
    expect(after.split(':')[4]).toBe(before.split(':')[4])
  })

  it('stamp reacts to the report log size and to a Cursor WAL write', async () => {
    const fx = cursorFixtures()
    const deps = fixtureDeps(fx)
    const c = make(deps)
    await c.collect(DAY)
    await c.settled()
    const base = (await c.status()).stamp
    expect(base.split(':')[4]).toBe('true')
    writeFileSync(deps.reportLogFile, '{"x":1}\n')
    const withLog = (await c.status()).stamp
    expect(withLog).not.toBe(base)
    writeFileSync(`${fx.cursorStateDb}-wal`, 'w')
    expect((await c.status()).stamp).not.toBe(withLog)
  })

  it('between full listings status() re-stats only recent files and project dirs, not every transcript', async () => {
    const claudeDir = claudeCopy()
    const proj = join(claudeDir, 'projects', '-fx-proj-a')
    const old = new Date(2026, 0, 2)
    for (let i = 0; i < 150; i++) {
      writeFileSync(join(proj, `bulk-${i}.jsonl`), '{}\n')
      utimesSync(join(proj, `bulk-${i}.jsonl`), old, old)
    }
    let clock = fixtureDeps().now()
    const c = make(fixtureDeps({ claudeDir, now: () => clock }), { background: false })
    await c.status()
    lstatCount.n = 0
    clock += 10_000 // inside the 60 s full-listing interval
    await c.status()
    expect(lstatCount.n).toBeGreaterThan(0)
    expect(lstatCount.n).toBeLessThan(25)
  })

  it('a new transcript changes the stamp at once, through its directory mtime', async () => {
    const claudeDir = claudeCopy()
    const proj = join(claudeDir, 'projects', '-fx-proj-a')
    const fixed = new Date(2026, 9, 1, 12, 0)
    for (const d of [join(claudeDir, 'projects'), proj, join(claudeDir, 'projects', '-fx-proj-b')]) utimesSync(d, fixed, fixed)
    let clock = fixtureDeps().now()
    const c = make(fixtureDeps({ claudeDir, now: () => clock }), { background: false })
    const before = (await c.status()).stamp
    clock += 10_000
    writeFileSync(join(proj, 'brand-new.jsonl'), '{}\n')
    const bump = new Date(Date.now() + 20_000)
    utimesSync(proj, bump, bump)
    expect((await c.status()).stamp).not.toBe(before)
  })
})
