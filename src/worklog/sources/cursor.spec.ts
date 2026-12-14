import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSqliteAvailable } from '../../sqlite.js'
import { buildStateDb, buildTrackingDb, execSql, type FixtureComposer } from '../../__fixtures__/worklog/cursor-db.js'
import { outsideRoots } from '../../__fixtures__/worklog/fs-recorder.js'
import { fixtureProbe } from '../../__fixtures__/worklog/fixture-deps.js'
import { isExcludedPath, resolveProjectRoot } from '../project-root.js'
import { createPacer, listComposerHeaders, listHeadersByIds, NO_WORKSPACE_KEY, type CursorEntry } from './cursor.js'
import { readCursorComposers, toCursorSessions } from './cursor-sessions.js'

// Task 3.6: openDatabase is an ESM named export, so it is wrapped with a
// module mock that records every opened path and every SQL statement while
// keeping real behavior (the fixture DBs must still open).
const opened = vi.hoisted(() => [] as string[])
const queries = vi.hoisted(() => [] as Array<{ sql: string; params: unknown[] }>)
vi.mock('../../sqlite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../sqlite.js')>()
  return {
    ...real,
    openDatabase: (p: string) => {
      opened.push(p)
      const db = real.openDatabase(p)
      return {
        query: (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params })
          return db.query(sql, params)
        },
        close: () => db.close(),
      }
    },
  }
})

const MIN = 60_000
const T0 = Date.UTC(2026, 8, 30, 9, 0) // 2026-09-30T09:00:00Z
const root = mkdtempSync(join(tmpdir(), 'tt-cursor-src-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  opened.length = 0
  queries.length = 0
})

let n = 0
function dbs(composers: FixtureComposer[], hashes: Parameters<typeof buildTrackingDb>[1] = [], summaries: Parameters<typeof buildTrackingDb>[2] = [], opts: { headers?: boolean } = {}) {
  const dir = join(root, `c${n++}`)
  const stateDb = join(dir, 'state.vscdb')
  const trackingDb = join(dir, 'ai-code-tracking.db')
  buildStateDb(stateDb, composers, opts)
  buildTrackingDb(trackingDb, hashes, summaries)
  return { dir, stateDb, trackingDb }
}

const resolve = (p: string) => resolveProjectRoot(p, fixtureProbe)
const isExcluded = (p: string) => isExcludedPath(p, { home: '/fx-home', tmpDirs: [], recapCwd: '/fx-home/recap', extra: [] })
const read = (d: { stateDb: string; trackingDb: string }, sinceMs = 0) =>
  readCursorComposers({ stateDb: d.stateDb, trackingDb: d.trackingDb, sinceMs, resolve, isExcluded })

describe.skipIf(!isSqliteAvailable())('listComposerHeaders: NULL and empty columns', () => {
  const iso = (ms: number) => new Date(ms).toISOString()

  it('a header with NULL lastUpdatedAt falls back to createdAt (and the window filter uses it)', async () => {
    const d = dbs([
      { id: 'recent', createdAt: T0, lastUpdatedAt: 0, name: 'recent', fsPath: '/fx/proj-a', bubbles: [iso(T0)] },
      { id: 'ancient', createdAt: T0 - 900 * MIN, lastUpdatedAt: 0, name: 'ancient', fsPath: '/fx/proj-a', bubbles: [iso(T0 - 900 * MIN)] },
    ])
    execSql(d.stateDb, 'UPDATE composerHeaders SET lastUpdatedAt = NULL')
    const list = await listComposerHeaders(d.stateDb, T0 - MIN)
    expect(list.headers.map((h) => [h.composerId, h.lastUpdatedAt])).toEqual([['recent', T0]])
  })

  it('a composerData fallback row without lastUpdatedAt falls back to createdAt', async () => {
    const d = dbs([{ id: 'legacy', createdAt: T0, lastUpdatedAt: T0, name: 'legacy', fsPath: '/fx/proj-a' }], [], [], { headers: false })
    execSql(d.stateDb, `UPDATE cursorDiskKV SET value = json_remove(value, '$.lastUpdatedAt') WHERE key = 'composerData:legacy'`)
    const list = await listComposerHeaders(d.stateDb, T0 - MIN)
    expect(list.headers.map((h) => [h.composerId, h.lastUpdatedAt])).toEqual([['legacy', T0]])
  })

  it('an empty or NULL composerId is skipped instead of colliding on the empty string', async () => {
    const d = dbs([
      { id: 'ok', createdAt: T0, lastUpdatedAt: T0, name: 'ok', fsPath: '/fx/proj-a' },
      { id: '', createdAt: T0, lastUpdatedAt: T0, name: 'blank', fsPath: '/fx/proj-a' },
      { id: 'gone', createdAt: T0, lastUpdatedAt: T0, name: 'null-id', fsPath: '/fx/proj-a' },
    ])
    execSql(d.stateDb, "UPDATE composerHeaders SET composerId = NULL WHERE composerId = 'gone'")
    const list = await listComposerHeaders(d.stateDb, 0)
    expect(list.headers.map((h) => h.composerId)).toEqual(['ok'])
  })

  it('an empty composerData key suffix is skipped too', async () => {
    const d = dbs([{ id: 'ok', createdAt: T0, lastUpdatedAt: T0, name: 'ok' }, { id: '', createdAt: T0, lastUpdatedAt: T0, name: 'blank' }], [], [], { headers: false })
    const list = await listComposerHeaders(d.stateDb, 0)
    expect(list.headers.map((h) => h.composerId)).toEqual(['ok'])
  })
})

const entry = (o: Partial<CursorEntry> & { points: number[] }): CursorEntry =>
  ({ lastUpdatedAt: 1, title: 't', titleKind: 'composer-name', fsPath: '/fx/proj-a', subagent: false, parentId: '', ...o })

describe.skipIf(!isSqliteAvailable())('listHeadersByIds', () => {
  const comps: FixtureComposer[] = [
    { id: 'old', createdAt: 1, lastUpdatedAt: 2, name: 'Old', fsPath: '/fx/proj-a' },
    { id: 'kid', createdAt: 5, lastUpdatedAt: 6, isSubagent: true, parentId: 'old' },
    { id: 'other', createdAt: 7, lastUpdatedAt: 8, name: 'Other' },
  ]
  it('returns exactly the asked composers of any age and ignores unknown ids (headers table)', async () => {
    const d = dbs(comps)
    const r = await listHeadersByIds(d.stateDb, ['old', 'kid', 'gone'])
    expect(r.found).toBe(true)
    expect(r.headers.map((h) => [h.composerId, h.fsPath, h.parentId, h.isSubagent]).sort()).toEqual([
      ['kid', '', 'old', true], ['old', '/fx/proj-a', '', false],
    ])
  })
  it('falls back to composerData when composerHeaders is missing', async () => {
    const d = dbs(comps, [], [], { headers: false })
    const r = await listHeadersByIds(d.stateDb, ['old', 'gone'])
    expect(r.headers.map((h) => [h.composerId, h.fsPath])).toEqual([['old', '/fx/proj-a']])
  })
})

describe('toCursorSessions: subagent folding', () => {
  it('nested subagents fold into the root parent transitively and keep their points', () => {
    const entries = new Map<string, CursorEntry>([
      ['root', entry({ points: [T0], title: 'Root chat' })],
      ['sub1', entry({ points: [T0 + MIN], subagent: true, parentId: 'root', title: 'S1' })],
      ['sub2', entry({ points: [T0 + 2 * MIN], subagent: true, parentId: 'sub1', title: 'S2' })],
    ])
    const r = toCursorSessions(entries, resolve, isExcluded)
    expect(r.sessions).toHaveLength(1)
    expect(r.sessions[0]).toMatchObject({ sessionId: 'root', title: 'Root chat', points: [T0, T0 + MIN, T0 + 2 * MIN] })
  })

  it('a subagent cycle never loops and every member stays visible', () => {
    const entries = new Map<string, CursorEntry>([
      ['a', entry({ points: [T0], subagent: true, parentId: 'b' })],
      ['b', entry({ points: [T0 + MIN], subagent: true, parentId: 'a' })],
    ])
    const r = toCursorSessions(entries, resolve, isExcluded)
    expect(r.sessions.flatMap((s) => s.points).sort()).toEqual([T0, T0 + MIN])
  })

  it('an orphaned subagent (parent outside the window) takes the parent workspace from the persisted index', () => {
    const entries = new Map<string, CursorEntry>([['orphan', entry({ points: [T0], subagent: true, parentId: 'parent', fsPath: '' })]])
    const known: Record<string, CursorEntry> = { parent: entry({ points: [T0 - 900 * MIN], fsPath: '/fx/proj-a/src' }), orphan: entries.get('orphan')! }
    const r = toCursorSessions(entries, resolve, isExcluded, undefined, known)
    expect(r.sessions).toHaveLength(1)
    expect(r.sessions[0]!.project).toEqual({ key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' })
    expect(toCursorSessions(entries, resolve, isExcluded).sessions[0]!.project.key).toBe(NO_WORKSPACE_KEY)
  })

  it('a subagent whose middle ancestor is outside the window still folds into the in-window root', () => {
    const entries = new Map<string, CursorEntry>([
      ['root', entry({ points: [T0] })],
      ['sub2', entry({ points: [T0 + MIN], subagent: true, parentId: 'sub1' })],
    ])
    const known: Record<string, CursorEntry> = { sub1: entry({ points: [], subagent: true, parentId: 'root' }) }
    const r = toCursorSessions(entries, resolve, isExcluded, undefined, known)
    expect(r.sessions).toHaveLength(1)
    expect(r.sessions[0]).toMatchObject({ sessionId: 'root', points: [T0, T0 + MIN] })
  })
})

describe.skipIf(!isSqliteAvailable())('readCursorComposers', () => {
  it('composer name + workspace path', async () => {
    const d = dbs([{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + 20 * MIN, name: 'Fix login', fsPath: '/fx/proj-a/src', bubbles: [new Date(T0).toISOString(), new Date(T0 + 20 * MIN).toISOString()] }])
    const r = await read(d)
    expect(r.found).toBe(true)
    expect(r.sessions).toEqual([
      { source: 'cursor', sessionId: 'c1', project: { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }, title: 'Fix login', titleKind: 'composer-name', points: [T0, T0 + 20 * MIN] },
    ])
  })

  it('bubble ISO/seconds/ms timestamps become minute points', async () => {
    const d = dbs([{
      id: 'c1', createdAt: T0, lastUpdatedAt: T0 + 30 * MIN, name: 'n', fsPath: '/fx/proj-a',
      bubbles: [new Date(T0 + 10_000).toISOString(), Math.floor((T0 + 5 * MIN + 20_000) / 1000), T0 + 10 * MIN + 30_000, null],
    }])
    const r = await read(d)
    expect(r.sessions[0]!.points).toEqual([T0, T0 + 5 * MIN, T0 + 10 * MIN])
  })

  it('ai_code_hashes adds points', async () => {
    const d = dbs(
      [{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + 60 * MIN, name: 'n', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] }],
      [{ conversationId: 'c1', timestamp: T0 + 40 * MIN + 5000, fileName: '/fx/proj-a/x.ts' }, { conversationId: 'other', timestamp: T0 + 50 * MIN, fileName: '/fx/proj-b/y.ts' }],
    )
    const r = await read(d)
    expect(r.sessions[0]!.points).toEqual([T0, T0 + 40 * MIN])
  })

  it('no workspace falls back to fileName git root', async () => {
    const d = dbs(
      [{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'n', bubbles: [new Date(T0).toISOString()] }],
      [{ conversationId: 'c1', timestamp: T0, fileName: '/fx/proj-b/deep/dir/file.ts' }],
    )
    const r = await read(d)
    expect(r.sessions[0]!.project).toEqual({ key: '/fx/proj-b', name: 'proj-b', path: '/fx/proj-b' })
  })

  it('no workspace and no hashes -> cursor (no workspace)', async () => {
    const d = dbs([{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'n', bubbles: [new Date(T0).toISOString()] }])
    const r = await read(d)
    expect(r.sessions[0]!.project).toEqual({ key: NO_WORKSPACE_KEY, name: 'cursor (no workspace)', path: '' })
  })

  it('empty name uses the summary title, then Untitled Cursor chat', async () => {
    const d = dbs(
      [
        { id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: '', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] },
        { id: 'c2', createdAt: T0, lastUpdatedAt: T0 + MIN, name: null, fsPath: '/fx/proj-a', bubbles: [new Date(T0 + 30 * MIN).toISOString()] },
      ],
      [],
      [{ conversationId: 'c1', title: 'From summary' }],
    )
    const r = await read(d)
    const by = new Map(r.sessions.map((s) => [s.sessionId, s]))
    expect(by.get('c1')).toMatchObject({ title: 'From summary', titleKind: 'summary' })
    expect(by.get('c2')).toMatchObject({ title: 'Untitled Cursor chat', titleKind: 'fallback' })
  })

  it('a composer without bubbles or hashes uses createdAt and lastUpdatedAt', async () => {
    const d = dbs([{ id: 'c1', createdAt: T0 + 3000, lastUpdatedAt: T0 + 25 * MIN + 7000, name: 'n', fsPath: '/fx/proj-a' }])
    const r = await read(d)
    expect(r.sessions[0]!.points).toEqual([T0, T0 + 25 * MIN])
  })

  it('subagent points go to subagentInfo.parentComposerId and never set a title', async () => {
    const d = dbs([
      { id: 'parent', createdAt: T0, lastUpdatedAt: T0 + 40 * MIN, name: 'Parent chat', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] },
      { id: 'sub', createdAt: T0, lastUpdatedAt: T0 + 40 * MIN, name: 'Sub name', fsPath: '/fx/proj-a', isSubagent: true, parentId: 'parent', bubbles: [new Date(T0 + 30 * MIN).toISOString()] },
      { id: 'lonely', createdAt: T0, lastUpdatedAt: T0 + 40 * MIN, name: 'Lonely sub name', fsPath: '/fx/proj-b', isSubagent: true, parentId: 'absent', bubbles: [new Date(T0 + 35 * MIN).toISOString()] },
    ])
    const r = await read(d)
    const by = new Map(r.sessions.map((s) => [s.sessionId, s]))
    expect(by.get('parent')).toMatchObject({ title: 'Parent chat', points: [T0, T0 + 30 * MIN] })
    expect(by.has('sub')).toBe(false)
    expect(by.get('lonely')).toMatchObject({ title: 'Untitled Cursor chat', titleKind: 'fallback', points: [T0 + 35 * MIN] })
  })

  it('composer older than sinceMs gets no bubble query', async () => {
    const d = dbs([
      { id: 'old', createdAt: T0 - 100 * MIN, lastUpdatedAt: T0 - 90 * MIN, name: 'old', fsPath: '/fx/proj-a', bubbles: [new Date(T0 - 95 * MIN).toISOString()] },
      { id: 'new', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'new', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] },
    ])
    const r = await read(d, T0 - MIN)
    expect(r.sessions.map((s) => s.sessionId)).toEqual(['new'])
    const bubbleParams = queries.filter((q) => q.sql.includes('bubbleId') || q.params.some((p) => String(p).startsWith('bubbleId:'))).map((q) => String(q.params[0]))
    expect(bubbleParams).toEqual(['bubbleId:new:'])
  })

  it('composerHeaders missing -> composerData fallback + note', async () => {
    const d = dbs([
      { id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'Legacy', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] },
      { id: 'c0', createdAt: T0 - 500 * MIN, lastUpdatedAt: T0 - 400 * MIN, name: 'Too old', fsPath: '/fx/proj-a', bubbles: [new Date(T0 - 450 * MIN).toISOString()] },
    ], [], [], { headers: false })
    const r = await read(d, T0 - MIN)
    expect(r.found).toBe(true)
    expect(r.sessions.map((s) => s.title)).toEqual(['Legacy'])
    expect(r.notes).toContain('composerHeaders missing; using composerData')
  })

  it('excluded workspace is dropped and counted', async () => {
    const d = dbs([{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'n', fsPath: '/fx-home/.cursor/x', bubbles: [new Date(T0).toISOString()] }])
    const r = await read(d)
    expect(r.sessions).toEqual([])
    expect(r.excluded).toBe(1)
  })

  it('missing db -> found:false reason', async () => {
    const r = await readCursorComposers({ stateDb: join(root, 'nope', 'state.vscdb'), trackingDb: join(root, 'nope', 't.db'), sinceMs: 0, resolve, isExcluded })
    expect(r.found).toBe(false)
    expect(r.reason).toMatch(/not found/i)
    expect(r.sessions).toEqual([])
  })

  it('a missing tracking db only adds a note', async () => {
    const d = dbs([{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'n', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] }])
    const r = await readCursorComposers({ stateDb: d.stateDb, trackingDb: join(root, 'nope', 't.db'), sinceMs: 0, resolve, isExcluded })
    expect(r.found).toBe(true)
    expect(r.sessions).toHaveLength(1)
    expect(r.notes.join(' ')).toMatch(/tracking/i)
  })

  it('query strings never contain $.text or richText, and never read file content', async () => {
    const d = dbs(
      [{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'n', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] }],
      [{ conversationId: 'c1', timestamp: T0, fileName: '/fx/proj-a/x.ts' }],
    )
    const r = await read(d)
    expect(queries.length).toBeGreaterThan(3)
    for (const q of queries) {
      expect(q.sql).not.toMatch(/\$\.text|richText|tracked_file_content|codeBlock|SELECT\s+\*|\bLIKE\b/i)
    }
    expect(JSON.stringify(r)).not.toContain('PRIVATE')
  })

  it('only opens the databases it was given', async () => {
    const d = dbs([{ id: 'c1', createdAt: T0, lastUpdatedAt: T0 + MIN, name: 'n', fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] }])
    await read(d)
    expect(opened.length).toBeGreaterThan(0)
    expect(outsideRoots(opened, [root])).toEqual([])
  })
})

// node:sqlite calls are synchronous: the reader must give the event loop real idle
// windows (not just one turn per composer) or every other request stalls behind it.
describe('createPacer', () => {
  it('yields a turn while inside the work slice and sleeps once the slice is used up', async () => {
    let clock = 0
    const sleeps: number[] = []
    const pace = createPacer({ sliceMs: 20, sleepMs: 15, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms } })
    clock = 5
    await pace()
    clock = 19
    await pace()
    expect(sleeps).toEqual([])
    clock = 20
    await pace()
    expect(sleeps).toEqual([15])
    clock += 10 // a new slice started after the sleep; 10 ms of work is still inside it
    await pace()
    expect(sleeps).toEqual([15])
    clock += 10
    await pace()
    expect(sleeps).toEqual([15, 15])
  })

  it('readCursorComposers paces between composers (real sleeps are requested while a slow read runs)', async () => {
    const sleeps: number[] = []
    const d = dbs(Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, createdAt: T0, lastUpdatedAt: T0 + MIN, name: `n${i}`, fsPath: '/fx/proj-a', bubbles: [new Date(T0).toISOString()] })))
    let clock = 0
    const { readCursorEntries, listComposerHeaders } = await import('./cursor.js')
    const list = await listComposerHeaders(d.stateDb, 0)
    await readCursorEntries({
      stateDb: d.stateDb, trackingDb: d.trackingDb, headers: list.headers,
      pace: createPacer({ sliceMs: 10, sleepMs: 1, now: () => (clock += 6), sleep: async (ms) => { sleeps.push(ms) } }),
    })
    expect(sleeps.length).toBeGreaterThan(0)
  })
})
