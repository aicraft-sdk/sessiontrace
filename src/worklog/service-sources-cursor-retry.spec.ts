import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSqliteAvailable } from '../sqlite.js'
import { buildStateDb, buildTrackingDb, execSql } from '../__fixtures__/worklog/cursor-db.js'
import { fixtureDeps } from '../__fixtures__/worklog/fixture-deps.js'
import { loadIndex } from './index-cache.js'
import { createSourceCollector, INDEX_FILE, type CollectorOptions, type SourceCollector } from './service-sources.js'
import type { WorklogDeps } from './deps.js'

// Retry/backoff behavior of the Cursor source (remfix P3-2: H1, M1, M2, L2-L4). openDatabase is
// wrapped so a database path can look locked and every open is counted ("bounded DB opens").
const locked = vi.hoisted(() => new Set<string>())
/** Path -> how many more opens fail as busy before the DB "unlocks" by itself. */
const failOpens = vi.hoisted(() => new Map<string, number>())
const opened = vi.hoisted(() => [] as string[])
/** Path -> callback run (once) the first time that DB is opened: lets a spec act in the middle of a pass. */
const onOpen = vi.hoisted(() => new Map<string, () => void>())
vi.mock('../sqlite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../sqlite.js')>()
  return {
    ...real,
    openDatabase: (p: string) => {
      opened.push(p)
      const hook = onOpen.get(p)
      if (hook) { onOpen.delete(p); hook() }
      if (locked.has(p)) throw new Error('database is locked')
      const left = failOpens.get(p) ?? 0
      if (left > 0) {
        failOpens.set(p, left - 1)
        throw new Error('database is locked')
      }
      return real.openDatabase(p)
    },
  }
})

const MIN = 60_000
const HOUR = 60 * MIN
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
function fixtures(withTracking = true) {
  const base = mkdtempSync(join(tmpdir(), 'tt-ssr-'))
  made.push(base)
  const stateDb = join(base, 'state.vscdb')
  const trackingDb = join(base, 'ai-tracking', 'ai-code-tracking.db')
  buildStateDb(stateDb, [
    { id: 'cmp-a', createdAt: at(11, 0), lastUpdatedAt: at(11, 30), name: 'Cursor refactor', fsPath: '/fx/proj-a', bubbles: [iso(at(11, 0))] },
    { id: 'cmp-b', createdAt: at(13, 0), lastUpdatedAt: at(13, 10), name: 'Second chat', fsPath: '/fx/proj-a', bubbles: [iso(at(13, 0))] },
  ])
  if (withTracking) buildTrackingDb(trackingDb, [{ conversationId: 'cmp-a', timestamp: at(11, 45), fileName: '/fx/proj-a/x.ts' }])
  return { cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base }
}
const depsFor = (fx: ReturnType<typeof fixtures>, extra: Partial<WorklogDeps> = {}) => fixtureDeps({ ...fx, now: () => clock, ...extra })
const opens = (path: string) => opened.filter((p) => p === path).length

beforeAll(() => { prevTz = process.env['TZ']; process.env['TZ'] = 'Europe/Madrid' })
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => {
  locked.clear()
  failOpens.clear()
  onOpen.clear()
  opened.length = 0
  clock = new Date(2026, 9, 1, 10, 0).getTime()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(async () => {
  locked.clear()
  await Promise.all(collectors.splice(0).map((c) => c.settled()))
  vi.restoreAllMocks()
})

describe.skipIf(!isSqliteAvailable())('H1: an absent tracking DB is stable, not retried', () => {
  it('no churn over a simulated hour of polls: no tracking opens, no re-reads, one stable note', async () => {
    const fx = fixtures(false)
    const c = make(depsFor(fx))
    const first = await c.collect(DAY)
    await c.settled()
    expect(first.sources.cursor.notes).toEqual(['Cursor tracking data not present'])
    const stateAfterIndexing = opens(fx.cursorStateDb)
    const stamp0 = (await c.status()).stamp
    for (let t = 0; t < HOUR; t += 5000) {
      clock += 5000
      await c.status()
    }
    expect(opens(fx.cursorTrackingDb)).toBe(0)
    expect(opens(fx.cursorStateDb)).toBe(stateAfterIndexing) // polls never re-open the state DB
    expect((await c.status()).stamp).toBe(stamp0)
    const again = await c.collect(DAY)
    expect(opens(fx.cursorStateDb)).toBe(stateAfterIndexing + 1) // one header list, zero composer reads
    expect(again.sources.cursor.notes).toEqual(['Cursor tracking data not present'])
    expect(again.indexing.done).toBe(true)
  }, 120_000) // 720 simulated polls

  it('re-reads the chats once the tracking file appears (stamp changes), then the note goes away', async () => {
    const fx = fixtures(false)
    const c = make(depsFor(fx))
    await c.collect(DAY)
    await c.settled()
    const before = await c.status()
    buildTrackingDb(fx.cursorTrackingDb, [{ conversationId: 'cmp-a', timestamp: at(11, 45), fileName: '/fx/proj-a/x.ts' }])
    expect((await c.status()).stamp).not.toBe(before.stamp)
    const r = await c.collect(DAY)
    await c.settled()
    expect(r.sessions.find((s) => s.sessionId === 'cmp-a')!.points).toEqual([at(11, 0), at(11, 45)])
    expect(r.sources.cursor.notes ?? []).toEqual([])
    expect(opens(fx.cursorTrackingDb)).toBeGreaterThan(0)
    const settledOpens = opens(fx.cursorTrackingDb)
    await c.collect(DAY)
    expect(opens(fx.cursorTrackingDb)).toBe(settledOpens) // now complete: no more tracking reads
  })
})

describe.skipIf(!isSqliteAvailable())('H1b: the tracking file appears while the state DB keeps failing', () => {
  it('retry passes back off instead of re-opening the state DB on every poll', async () => {
    const fx = fixtures(false)
    const c = make(depsFor(fx))
    await c.collect(DAY)
    await c.settled()
    buildTrackingDb(fx.cursorTrackingDb, [{ conversationId: 'cmp-a', timestamp: at(11, 45), fileName: '/fx/proj-a/x.ts' }])
    locked.add(fx.cursorStateDb)
    opened.length = 0
    await c.status() // the tracking file is new: one retry pass runs and fails on the locked state DB
    await c.settled()
    const afterFirstPass = opens(fx.cursorStateDb)
    expect(afterFirstPass).toBeGreaterThan(0)
    for (let i = 0; i < 4; i++) {
      clock += 5000 // 20 s in total, under the 30 s base backoff
      await c.status()
      await c.settled()
    }
    expect(opens(fx.cursorStateDb)).toBe(afterFirstPass)
    locked.clear()
    clock += 31_000
    await c.status() // backoff elapsed: the chats are re-read now that the DB is readable
    await c.settled()
    expect(opens(fx.cursorStateDb)).toBeGreaterThan(afterFirstPass)
    const r = await c.collect(DAY)
    expect(r.sessions.find((x) => x.sessionId === 'cmp-a')!.points).toEqual([at(11, 0), at(11, 45)])
  })
})

describe.skipIf(!isSqliteAvailable())('close() during a quiet tracking retry pass', () => {
  it('stops reading composers once the collector is closed', async () => {
    const base = mkdtempSync(join(tmpdir(), 'tt-ssr-close-'))
    made.push(base)
    const stateDb = join(base, 'state.vscdb')
    const trackingDb = join(base, 't', 'ai-code-tracking.db')
    buildStateDb(stateDb, Array.from({ length: 250 }, (_, i) => ({ id: `c${i}`, createdAt: at(9, 0) + i, lastUpdatedAt: at(9, 1) + i, name: `chat ${i}`, fsPath: '/fx/proj-a', bubbles: [iso(at(9, 0))] })))
    buildTrackingDb(trackingDb, [])
    const deps = fixtureDeps({ cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base, now: () => clock })
    locked.add(trackingDb)
    const c = make(deps)
    await c.status()
    await c.settled()
    locked.clear()
    clock += 31_000
    onOpen.set(trackingDb, () => c.close()) // the retry pass opens the tracking DB right before reading its composers
    await c.status() // one retry pass, closed from inside it
    await c.settled()
    const pending = Number((await c.status()).stamp.split(':')[5])
    // A pass that honors close() reads at most the composer it was on; an unchecked one drains its whole 200-chat batch.
    expect(pending).toBeGreaterThanOrEqual(245)
  }, 120_000)
})

describe.skipIf(!isSqliteAvailable())('M1: a recovered warm-up stops retrying and the source reads healthy', () => {
  it('pass 1 busy, pass 2 ok: done, no further retries, status healthy', async () => {
    const fx = fixtures()
    failOpens.set(fx.cursorStateDb, 2) // pass 1: the open and its single busy retry both fail
    const c = make(depsFor(fx), { retryDelaysMs: [5, 5, 5, 5] })
    await c.status() // starts the warm-up
    await c.settled()
    const afterSettle = opens(fx.cursorStateDb)
    expect(afterSettle).toBe(2 + 2) // failed list (2 opens), then list + read; never a third pass
    await new Promise((r) => setTimeout(r, 40))
    expect(opens(fx.cursorStateDb)).toBe(afterSettle)
    const st = await c.status()
    expect(st.indexing).toEqual({ done: true, percent: 100 })
    expect(st.sources.cursor).toEqual({ found: true })
    expect(st.stamp.split(':').at(-1)).toBe('0') // failure token cleared
  })
})

describe.skipIf(!isSqliteAvailable())('pending resets when the state DB becomes unreadable', () => {
  it('a chat waiting for its inline read does not keep indexing.done false once the source is down', async () => {
    const fx = fixtures()
    const c = make(depsFor(fx), { background: false, inlineBudgetMs: 0 })
    const first = await c.collect(DAY)
    expect(first.indexing.done).toBe(false) // 2 chats still waiting
    locked.add(fx.cursorStateDb)
    const down = await c.collect(DAY)
    expect(down.sources.cursor).toMatchObject({ found: false })
    expect(down.indexing.done).toBe(true) // unknown, not "2 stale"
    expect((await c.status()).indexing.done).toBe(true)
  })
})

describe.skipIf(!isSqliteAvailable())('M2: the quiet retry pass only counts live composers', () => {
  it('a deleted composer flagged trackingMissing does not trigger a retry on every poll', async () => {
    const fx = fixtures()
    locked.add(fx.cursorTrackingDb)
    const c = make(depsFor(fx))
    await c.collect(DAY)
    await c.settled()
    execSql(fx.cursorStateDb, "DELETE FROM composerHeaders WHERE composerId = 'cmp-b'")
    locked.clear()
    clock += 31_000
    await c.status() // retry pass: cmp-a is re-read, cmp-b is gone
    await c.settled()
    const after = opens(fx.cursorStateDb)
    for (let t = 0; t < HOUR; t += 5000) {
      clock += 5000
      await c.status()
      await c.settled()
    }
    expect(opens(fx.cursorStateDb) - after).toBeLessThanOrEqual(2)
    c.flush()
    const idx = loadIndex(join(depsFor(fx).cacheDir, INDEX_FILE))
    expect(idx.cursor['cmp-b']).toBeUndefined()
  }, 120_000)

  it('an unreadable-tracking backlog is drained a capped batch per retry pass', async () => {
    const base = mkdtempSync(join(tmpdir(), 'tt-ssr-cap-'))
    made.push(base)
    const stateDb = join(base, 'state.vscdb')
    const trackingDb = join(base, 't', 'ai-code-tracking.db')
    buildStateDb(stateDb, Array.from({ length: 250 }, (_, i) => ({ id: `c${i}`, createdAt: at(9, 0) + i, lastUpdatedAt: at(9, 1) + i, name: `chat ${i}`, fsPath: '/fx/proj-a', bubbles: [iso(at(9, 0))] })))
    buildTrackingDb(trackingDb, [])
    const deps = fixtureDeps({ cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base, now: () => clock })
    locked.add(trackingDb)
    const c = make(deps)
    await c.status()
    await c.settled()
    c.flush()
    const flagged = () => Object.values(loadIndex(join(deps.cacheDir, INDEX_FILE)).cursor).filter((e) => e.trackingMissing === true).length
    expect(flagged()).toBe(250)
    locked.clear()
    clock += 31_000
    await c.status() // one retry pass
    await c.settled()
    c.flush()
    expect(flagged()).toBe(50) // 200 re-read, the rest wait for the next pass
  }, 120_000) // 250 fixture composers: a loaded CI machine needs more than the 5 s default
})

describe.skipIf(!isSqliteAvailable())('L4: the tracking backoff is monotonic', () => {
  const touch = (fx: ReturnType<typeof fixtures>, id: string, ms: number) =>
    execSql(fx.cursorStateDb, `UPDATE composerHeaders SET lastUpdatedAt = ${ms} WHERE composerId = '${id}'`)

  it('a single clean batch keeps the backoff; three consecutive clean passes reset it', async () => {
    const fx = fixtures()
    locked.add(fx.cursorTrackingDb)
    const c = make(depsFor(fx), { background: false })
    await c.collect(DAY) // failure 1 (30 s)
    clock += 31_000
    await c.collect(DAY) // failure 2 (60 s)
    locked.clear()
    const trackingOpens = () => opens(fx.cursorTrackingDb)
    const base = trackingOpens()
    touch(fx, 'cmp-b', at(13, 20))
    await c.collect(DAY) // only cmp-b is stale: one clean batch while cmp-a is still backed off
    expect(trackingOpens()).toBe(base + 1)
    await c.collect(DAY)
    expect(trackingOpens()).toBe(base + 1) // cmp-a was not made immediately due
    touch(fx, 'cmp-b', at(13, 30))
    await c.collect(DAY) // clean 2
    touch(fx, 'cmp-b', at(13, 40))
    await c.collect(DAY) // clean 3: the backoff resets
    const before = trackingOpens()
    const r = await c.collect(DAY)
    expect(trackingOpens()).toBeGreaterThan(before) // cmp-a is due now and re-read
    expect(r.sessions.find((s) => s.sessionId === 'cmp-a')!.points).toEqual([at(11, 0), at(11, 45)])
  })
})

describe.skipIf(!isSqliteAvailable())('M4: the indexing state is global, not per requested window', () => {
  it('switching day windows does not change the status stamp or the indexing state', async () => {
    const fx = fixtures()
    const c = make(depsFor(fx), { background: false, inlineBudgetMs: 0 }) // the chats stay waiting for their read
    await c.collect(DAY) // window with both chats
    const before = await c.status()
    expect(before.indexing.done).toBe(false)
    const later = { start: new Date(2026, 9, 1).getTime(), end: new Date(2026, 9, 2).getTime() } // no chat in this window
    await c.collect(later)
    const after = await c.status()
    expect(after.stamp).toBe(before.stamp)
    expect(after.indexing).toEqual(before.indexing)
    await c.collect(DAY)
    expect((await c.status()).stamp).toBe(before.stamp)
  })
})

describe('L2: a throwing warm-up pass is noted and retried, not silently finished', () => {
  const boom = (): never => { throw new TypeError('reader bug') }

  it('retries a bounded number of times, notes the failure, and drops the note once a pass succeeds', async () => {
    let calls = 0
    const read = vi.fn(async (file: string) => {
      if (calls++ === 0) boom()
      return (await import('./sources/claude.js')).readClaudeFile(file)
    })
    const c = make(fixtureDeps({ now: () => clock }), { readClaude: read, retryDelaysMs: [5, 5] })
    await c.status()
    await c.settled()
    expect(calls).toBeGreaterThan(1) // the second pass ran
    const st = await c.status()
    expect(st.indexing.done).toBe(true)
    const r = await c.collect(DAY)
    expect(r.general).toEqual([])
  })

  it('gives up after the delays, leaves a note, and does not loop', async () => {
    let throwing = true
    const read = vi.fn(async (file: string) => {
      if (throwing) boom()
      return (await import('./sources/claude.js')).readClaudeFile(file)
    })
    const c = make(fixtureDeps({ now: () => clock }), { readClaude: read, retryDelaysMs: [5, 5] })
    await c.status()
    await c.settled()
    expect(read).toHaveBeenCalledTimes(3) // first pass + one per delay
    await new Promise((r) => setTimeout(r, 40))
    expect(read).toHaveBeenCalledTimes(3)
    expect((await c.status()).indexing.done).toBe(true) // never a permanent spinner
    throwing = false
    const r = await c.collect(DAY)
    expect(r.general).toEqual(['background indexing failed; some data may be incomplete'])
  })
})

describe.skipIf(!isSqliteAvailable())('L3: close() ends the background work', () => {
  it('cancels the retry pause: no further passes run and settled() resolves at once', async () => {
    const fx = fixtures()
    locked.add(fx.cursorStateDb)
    const c = make(depsFor(fx), { retryDelaysMs: [60_000, 60_000] })
    await c.status() // pass 1 fails, the warm-up now sleeps 60 s
    await vi.waitFor(() => expect(opens(fx.cursorStateDb)).toBe(2)) // the open and its one busy retry
    await new Promise((r) => setTimeout(r, 20)) // the warm-up is asleep now
    const afterFirst = opens(fx.cursorStateDb)
    const t0 = Date.now()
    c.close()
    await c.settled()
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(opens(fx.cursorStateDb)).toBe(afterFirst)
  })

  it('a pass in flight stops at its next step and nothing is saved after close', async () => {
    const gates: Array<() => void> = []
    const read = vi.fn(async (file: string) => {
      await new Promise<void>((resolve) => gates.push(resolve))
      return (await import('./sources/claude.js')).readClaudeFile(file)
    })
    const cacheDir = join(mkdtempSync(join(tmpdir(), 'tt-ssr-close-')), 'never', 'created')
    made.push(join(cacheDir, '..', '..'))
    const c = make(fixtureDeps({ cacheDir, now: () => clock }), { readClaude: read })
    await c.status()
    await vi.waitFor(() => expect(gates.length).toBe(1))
    c.close()
    gates.shift()!() // the read in flight finishes; the pass must not start another
    await c.settled()
    expect(read).toHaveBeenCalledTimes(1)
    c.flush()
    expect(existsSync(join(cacheDir, '..'))).toBe(false) // saveIndex (mkdir -p) never ran
  })
})
