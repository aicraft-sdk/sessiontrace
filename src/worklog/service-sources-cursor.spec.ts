import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSqliteAvailable } from '../sqlite.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { fixtureDeps, FIXTURE_CLAUDE_DIR } from '../__fixtures__/worklog/fixture-deps.js'
import { loadIndex } from './index-cache.js'
import { readClaudeFile } from './sources/claude.js'
import { createSourceCollector, INDEX_FILE, type CollectorOptions, type SourceCollector } from './service-sources.js'
import type { WorklogDeps } from './deps.js'

// Failure and recovery behavior of the Cursor half of the collector. openDatabase is
// wrapped so a database path can be made to look locked (busy past the retry).
const locked = vi.hoisted(() => new Set<string>())
const opened = vi.hoisted(() => [] as string[])
vi.mock('../sqlite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sqlite.js')>()
  return {
    ...real,
    openDatabase: (p: string) => {
      opened.push(p)
      if (locked.has(p)) throw new Error('database is locked')
      return real.openDatabase(p)
    },
  }
})

const MIN = 60_000
const at = (h: number, m: number) => new Date(2026, 8, 30, h, m).getTime()
const iso = (ms: number) => new Date(ms).toISOString()
const DAY = { start: new Date(2026, 8, 30).getTime(), end: new Date(2026, 9, 1).getTime() }
const made: string[] = []
const collectors: SourceCollector[] = []
let prevTz: string | undefined
let clock = new Date(2026, 9, 1, 10, 0).getTime()

function make(deps: WorklogDeps, o?: CollectorOptions): SourceCollector {
  const c = createSourceCollector(deps, { retryDelaysMs: [5, 5], ...o })
  collectors.push(c)
  return c
}
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}
function cursorFixtures(withTracking = true) {
  const base = tmp('tt-ssc-')
  const stateDb = join(base, 'state.vscdb')
  const trackingDb = join(base, 'ai-tracking', 'ai-code-tracking.db')
  buildStateDb(stateDb, [
    { id: 'cmp-a', createdAt: at(11, 0), lastUpdatedAt: at(11, 30), name: 'Cursor refactor', fsPath: '/fx/proj-a', bubbles: [iso(at(11, 0))] },
    { id: 'cmp-b', createdAt: at(13, 0), lastUpdatedAt: at(13, 10), name: 'Second chat', fsPath: '/fx/proj-a', bubbles: [iso(at(13, 0))] },
  ])
  buildTrackingDb(trackingDb, withTracking ? [{ conversationId: 'cmp-a', timestamp: at(11, 45), fileName: '/fx/proj-a/x.ts' }] : [])
  return { cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base }
}
const depsFor = (fx: ReturnType<typeof cursorFixtures>, extra: Partial<WorklogDeps> = {}) => fixtureDeps({ ...fx, now: () => clock, ...extra })

beforeAll(() => { prevTz = process.env['TZ']; process.env['TZ'] = 'Europe/Madrid' })
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => {
  locked.clear()
  opened.length = 0
  clock = new Date(2026, 9, 1, 10, 0).getTime()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(async () => {
  locked.clear()
  await Promise.all(collectors.splice(0).map((c) => c.settled()))
  vi.restoreAllMocks()
})

describe.skipIf(!isSqliteAvailable())('tracking DB busy: not persisted as complete, retried, noted', () => {
  it('flags entries, notes it on the inline and the background path, then recovers and changes the stamp', async () => {
    const fx = cursorFixtures()
    const deps = depsFor(fx)
    locked.add(fx.cursorTrackingDb)
    const c = make(deps)
    const first = await c.collect(DAY)
    await c.settled()
    expect(first.sessions.filter((s) => s.source === 'cursor').map((s) => s.sessionId).sort()).toEqual(['cmp-a', 'cmp-b'])
    expect(first.sources.cursor.notes?.join(' ')).toMatch(/tracking data unavailable.*busy.*2 chats will be re-read/i)
    c.flush()
    const saved = loadIndex(join(deps.cacheDir, INDEX_FILE))
    expect(saved.cursor['cmp-a']).toMatchObject({ trackingMissing: true })
    const stuck = await c.status()

    locked.clear()
    clock += 31_000 // past the first retry backoff
    const again = await c.collect(DAY)
    const cmpA = again.sessions.find((s) => s.sessionId === 'cmp-a')!
    expect(cmpA.points).toEqual([at(11, 0), at(11, 45)]) // the tracking point arrived
    expect(again.sources.cursor.notes ?? []).toEqual([])
    c.flush()
    expect(loadIndex(join(deps.cacheDir, INDEX_FILE)).cursor['cmp-a']).not.toHaveProperty('trackingMissing')
    expect((await c.status()).stamp).not.toBe(stuck.stamp)
  })

  it('is not re-read before the retry backoff elapses, and is re-read afterwards', async () => {
    const fx = cursorFixtures()
    locked.add(fx.cursorTrackingDb)
    const c = make(depsFor(fx), { background: false })
    await c.collect(DAY)
    const trackingOpens = () => opened.filter((p) => p === fx.cursorTrackingDb).length
    const before = trackingOpens()
    await c.collect(DAY)
    expect(trackingOpens()).toBe(before)
    clock += 31_000
    await c.collect(DAY)
    expect(trackingOpens()).toBeGreaterThan(before)
  })

  // H1 supersedes "an absent tracking DB also marks entries incomplete": absent is a stable state (see
  // service-sources-cursor-retry.spec.ts for the no-churn and re-read-on-appearance behavior).
  it('an absent tracking DB is a stable info note, not a retried failure', async () => {
    const fx = cursorFixtures()
    rmSync(fx.cursorTrackingDb)
    const c = make(depsFor(fx), { background: false })
    const r = await c.collect(DAY)
    expect(r.sources.cursor.notes).toEqual(['Cursor tracking data not present'])
    c.flush()
  })
})

describe.skipIf(!isSqliteAvailable())('state DB busy during the warm-up', () => {
  it('records a source failure, retries a bounded number of times without a tight loop, and recovers', async () => {
    const fx = cursorFixtures()
    const c = make(depsFor(fx), { retryDelaysMs: [5, 5] })
    locked.add(fx.cursorStateDb)
    const live = await c.status() // starts the background pass
    expect(live.indexing.done).toBe(false)
    await c.settled()
    const stateOpens = opened.filter((p) => p === fx.cursorStateDb).length
    expect(stateOpens).toBeLessThanOrEqual(2 * 3 + 2) // 3 attempts, each opening twice (busy retry), plus the status probe slack
    const down = await c.status()
    expect(down.sources.cursor).toMatchObject({ found: false })
    expect(down.sources.cursor.reason).toMatch(/busy/i)
    expect(down.indexing.done).toBe(true) // gave up: never a permanent spinner
    await c.settled()
    expect(opened.filter((p) => p === fx.cursorStateDb).length).toBe(stateOpens) // no further attempts

    locked.clear()
    const r = await c.collect(DAY)
    expect(r.sources.cursor.found).toBe(true)
    const up = await c.status()
    expect(up.sources.cursor.found).toBe(true)
    expect(up.stamp).not.toBe(down.stamp)
  })
})

describe.skipIf(!isSqliteAvailable())('status and collect derive indexing from one state', () => {
  it('a Cursor composer still waiting for its inline read keeps status().indexing.done false', async () => {
    const c = make(depsFor(cursorFixtures()), { background: false, inlineBudgetMs: 0 })
    const r = await c.collect(DAY)
    expect(r.indexing.done).toBe(false)
    const st = await c.status()
    expect(st.indexing).toEqual(r.indexing)
  })
})

describe('stamp covers indexing progress', () => {
  function claudeBulk(files: number): string {
    const dir = tmp('tt-ssc-claude-')
    cpSync(FIXTURE_CLAUDE_DIR, dir, { recursive: true })
    const proj = join(dir, 'projects', '-fx-proj-a')
    const t = new Date(2026, 8, 30, 12, 0)
    for (let i = 0; i < files; i++) {
      writeFileSync(join(proj, `bulk-${i}.jsonl`), JSON.stringify({ type: 'user', timestamp: '2026-09-30T12:00:00+02:00', cwd: '/fx/proj-a', sessionId: `bulk-${i}`, message: { role: 'user', content: 'x' } }) + '\n')
      utimesSync(join(proj, `bulk-${i}.jsonl`), t, t)
    }
    return dir
  }

  it('changes with the percent bucket (5% steps) and not within one', async () => {
    const claudeDir = claudeBulk(40) // plus the fixture files that are not yet indexed
    const gates: Array<() => void> = []
    const read = vi.fn(async (file: string) => {
      await new Promise<void>((resolve) => gates.push(resolve))
      return readClaudeFile(file)
    })
    const c = make(fixtureDeps({ claudeDir, now: () => clock }), { readClaude: read })
    const stamps: string[] = []
    const advance = async () => {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0))
      gates.shift()!()
      await new Promise((r) => setTimeout(r, 15))
      stamps.push((await c.status()).stamp)
    }
    await c.status()
    for (let i = 0; i < 12; i++) await advance()
    const distinct = new Set(stamps)
    expect(distinct.size).toBeGreaterThan(2) // buckets crossed
    expect(distinct.size).toBeLessThan(stamps.length) // but not on every single file
    let finished = false
    const done = c.settled().then(() => { finished = true })
    while (!finished) {
      gates.shift()?.()
      await new Promise((r) => setTimeout(r, 2))
    }
    await done
  })
})

describe.skipIf(!isSqliteAvailable())('orphan transcripts in the diagnostics', () => {
  it('reports how many transcripts could not be attributed to a project', async () => {
    const fx = cursorFixtures()
    const dir = join(fx.cursorBaseDir, 'projects', '1777998430938', 'agent-transcripts', 'lost1')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'lost1.jsonl')
    writeFileSync(file, JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>lost</user_query>' }] } }) + '\n')
    const t = new Date(2026, 8, 30, 16, 5)
    utimesSync(file, t, t)
    const c = make(depsFor(fx), { background: false })
    const r = await c.collect(DAY)
    expect(r.sources.cursor.notes).toContain('1 Cursor transcript unattributed (its project folder could not be found)')
  })
})

describe.skipIf(!isSqliteAvailable())('orphaned subagents', () => {
  it('a subagent whose parent is outside the window takes the parent workspace from the persisted index', async () => {
    const base = tmp('tt-ssc-sub-')
    const stateDb = join(base, 'state.vscdb')
    const trackingDb = join(base, 't', 'ai-code-tracking.db')
    buildStateDb(stateDb, [
      { id: 'parent', createdAt: at(1, 0) - 40 * 24 * 60 * MIN, lastUpdatedAt: at(1, 0) - 40 * 24 * 60 * MIN + MIN, name: 'Old parent', fsPath: '/fx/proj-a', bubbles: [iso(at(1, 0) - 40 * 24 * 60 * MIN)] },
      { id: 'sub', createdAt: at(11, 0), lastUpdatedAt: at(11, 20), name: 'sub', isSubagent: true, parentId: 'parent', bubbles: [iso(at(11, 0))] },
    ])
    buildTrackingDb(trackingDb, [])
    const c = make(fixtureDeps({ cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base, now: () => clock }))
    await c.collect(DAY)
    await c.settled() // the warm-up indexes the old parent too
    const r = await c.collect(DAY)
    const sub = r.sessions.find((s) => s.sessionId === 'sub')!
    expect(sub.project.key).toBe('/fx/proj-a')
  })

  it('a subagent chain whose middle parent is outside the window and not indexed still takes the root parent workspace', async () => {
    const base = tmp('tt-ssc-chain-')
    const stateDb = join(base, 'state.vscdb')
    const trackingDb = join(base, 't', 'ai-code-tracking.db')
    const DAY_MS = 24 * 60 * MIN
    buildStateDb(stateDb, [
      { id: 'p0', createdAt: at(1, 0) - 40 * DAY_MS, lastUpdatedAt: at(1, 0) - 40 * DAY_MS + MIN, name: 'Old root', fsPath: '/fx/proj-a', bubbles: [iso(at(1, 0) - 40 * DAY_MS)] },
      { id: 's0', createdAt: at(11, 0) - DAY_MS, lastUpdatedAt: at(11, 5) - DAY_MS, name: 'mid', isSubagent: true, parentId: 'p0', bubbles: [iso(at(11, 0) - DAY_MS)] },
      { id: 'ss0', createdAt: at(11, 0), lastUpdatedAt: at(11, 20), name: 'leaf', isSubagent: true, parentId: 's0', bubbles: [iso(at(11, 0))] },
    ])
    buildTrackingDb(trackingDb, [])
    // background:false: nothing warms the index, so s0 and p0 are only reachable by a targeted lookup.
    const c = make(fixtureDeps({ cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base, now: () => clock }), { background: false })
    const r = await c.collect(DAY)
    const leaf = r.sessions.find((s) => s.sessionId === 'ss0')!
    expect(leaf.project.key).toBe('/fx/proj-a')
    expect(r.sessions.filter((s) => s.source === 'cursor').map((s) => s.sessionId)).toEqual(['ss0'])
  })
})
