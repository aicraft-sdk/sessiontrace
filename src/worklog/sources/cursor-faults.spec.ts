import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSqliteAvailable } from '../../sqlite.js'
import { buildStateDb, buildTrackingDb, execSql, type FixtureComposer, type FixtureHash } from '../../__fixtures__/worklog/cursor-db.js'
import { listComposerHeaders, readCursorEntries, TRACKING_PACE_ROWS } from './cursor.js'

// Faults around the Cursor readers: a tracking DB that is busy/absent/broken must not be
// recorded as "complete"; a malformed composerHeaders table falls back to composerData;
// unit mismatches in the tracking table are reported. openDatabase is wrapped so a path can
// be made to look locked and every SQL statement is recorded.
const fail = vi.hoisted(() => ({ locked: new Set<string>() }))
const queries = vi.hoisted(() => [] as Array<{ sql: string; params: unknown[] }>)
vi.mock('../../sqlite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../sqlite.js')>()
  return {
    ...real,
    openDatabase: (p: string) => {
      if (fail.locked.has(p)) throw new Error('database is locked')
      const db = real.openDatabase(p)
      return {
        query: (sql: string, params: unknown[] = []) => { queries.push({ sql, params }); return db.query(sql, params) },
        close: () => db.close(),
      }
    },
  }
})

const MIN = 60_000
const T0 = Date.UTC(2026, 8, 30, 9, 0)
const root = mkdtempSync(join(tmpdir(), 'tt-cursor-faults-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  fail.locked.clear()
  queries.length = 0
})

let n = 0
function dbs(composers: FixtureComposer[], hashes: FixtureHash[] = [], opts: { headers?: boolean } = {}) {
  const dir = join(root, `f${n++}`)
  const stateDb = join(dir, 'state.vscdb')
  const trackingDb = join(dir, 'ai-code-tracking.db')
  buildStateDb(stateDb, composers, opts)
  buildTrackingDb(trackingDb, hashes)
  return { dir, stateDb, trackingDb }
}
const composer = (id: string, createdAt = T0): FixtureComposer =>
  ({ id, createdAt, lastUpdatedAt: createdAt + MIN, name: id, fsPath: '/fx/proj-a', bubbles: [new Date(createdAt).toISOString()] })

async function readAll(d: { stateDb: string; trackingDb: string }, o: { pace?: () => Promise<void> } = {}) {
  const list = await listComposerHeaders(d.stateDb, 0)
  return readCursorEntries({ stateDb: d.stateDb, trackingDb: d.trackingDb, headers: list.headers, pace: o.pace ?? (async () => undefined) })
}

describe.skipIf(!isSqliteAvailable())('tracking read failures are not recorded as complete', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined) })

  it('healthy tracking: no trackingMissing flag, no note', async () => {
    const d = dbs([composer('c1')], [{ conversationId: 'c1', timestamp: T0 + 5 * MIN, fileName: '/fx/proj-a/x.ts' }])
    const r = await readAll(d)
    expect(r.trackingMissing).toBe(false)
    expect(r.notes).toEqual([])
    expect(r.entries.get('c1')).not.toHaveProperty('trackingMissing')
  })

  it('tracking DB busy past the retry: entries are flagged trackingMissing and a note says so', async () => {
    const d = dbs([composer('c1')], [{ conversationId: 'c1', timestamp: T0 + 5 * MIN, fileName: '/fx/proj-a/x.ts' }])
    fail.locked.add(d.trackingDb)
    const r = await readAll(d)
    expect(r.found).toBe(true)
    expect(r.trackingMissing).toBe(true)
    expect(r.entries.get('c1')).toMatchObject({ trackingMissing: true })
    expect(r.notes.join(' ')).toMatch(/tracking data unavailable.*busy/i)
  })

  // H1 (remfix P3-2) supersedes the earlier "absent = trackingMissing" rule: a file that is not there is a
  // stable state (Cursor never wrote tracking data), not a transient fault to retry.
  it('tracking DB absent: a stable state, flagged trackingAbsent (not trackingMissing) with an info note', async () => {
    const d = dbs([composer('c1')])
    const r = await readCursorEntries({
      stateDb: d.stateDb, trackingDb: join(root, 'nope', 't.db'), pace: async () => undefined,
      headers: (await listComposerHeaders(d.stateDb, 0)).headers,
    })
    expect(r.trackingMissing).toBe(false)
    expect(r.trackingAbsent).toBe(true)
    expect(r.entries.get('c1')).toMatchObject({ trackingAbsent: true })
    expect(r.entries.get('c1')).not.toHaveProperty('trackingMissing')
    expect(r.notes).toEqual(['Cursor tracking data not present'])
  })

  it('tracking DB with a broken schema (no ai_code_hashes table): flagged trackingMissing', async () => {
    const d = dbs([composer('c1')])
    execSql(d.trackingDb, 'DROP TABLE ai_code_hashes')
    const r = await readAll(d)
    expect(r.entries.get('c1')).toMatchObject({ trackingMissing: true })
    expect(r.notes.join(' ')).toMatch(/tracking data unavailable/i)
  })
})

describe.skipIf(!isSqliteAvailable())('composerHeaders schema faults', () => {
  it('a composerHeaders table that fails to query falls back to composerData with the error code in the note (no path)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const d = dbs([composer('legacy')], [], { headers: false })
    execSql(d.stateDb, 'CREATE TABLE composerHeaders (composerId TEXT)') // columns the reader selects are missing
    const list = await listComposerHeaders(d.stateDb, 0)
    err.mockRestore()
    expect(list.found).toBe(true)
    expect(list.headers.map((h) => h.composerId)).toEqual(['legacy'])
    expect(list.notes).toHaveLength(1)
    expect(list.notes[0]).toMatch(/composerHeaders .*ERR_SQLITE_ERROR.*using composerData/)
    expect(list.notes[0]).not.toContain(root)
  })
})

describe.skipIf(!isSqliteAvailable())('tracking table sanity and read shape', () => {
  it('a non-empty tracking table with no rows in the window adds a unit-sanity note', async () => {
    const d = dbs([composer('c1', T0)], [{ conversationId: 'c1', timestamp: T0 - 900 * 24 * 60 * MIN, fileName: '/fx/proj-a/x.ts' }])
    const r = await readAll(d)
    expect(r.notes.join(' ')).toMatch(/tracking data has no rows in this period/i)
    expect(r.trackingMissing).toBe(false)
  })

  it('an empty tracking table adds no note', async () => {
    const r = await readAll(dbs([composer('c1')]))
    expect(r.notes).toEqual([])
  })

  it('minCreated ignores headers whose createdAt is 0', async () => {
    const d = dbs([composer('c1', T0), { ...composer('zero', T0), createdAt: 0 }])
    await readAll(d)
    const q = queries.find((x) => x.sql.includes('FROM ai_code_hashes WHERE createdAt'))!
    expect(q.params).toEqual([T0])
  })

  it('many tracking rows collapse to distinct minute points, and the reader paces inside the loop', async () => {
    const rows: FixtureHash[] = Array.from({ length: TRACKING_PACE_ROWS * 2 + 50 }, (_, i) => ({ conversationId: 'c1', timestamp: T0 + 10 * MIN + i * 1000, fileName: '/fx/proj-a/x.ts' }))
    const d = dbs([composer('c1')], rows)
    let paces = 0
    const r = await readAll(d, { pace: async () => { paces++ } })
    const distinct = new Set(rows.map((x) => Math.floor((x.timestamp as number) / MIN))).size
    expect(r.entries.get('c1')!.points.length).toBe(distinct + 1) // + the bubble minute at T0
    expect(paces).toBeGreaterThanOrEqual(3) // one per composer + one per TRACKING_PACE_ROWS rows
  }, 120_000) // fixture-heavy: a loaded CI machine needs more than the 5 s default
})
