import { describe, it, expect, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSqliteAvailable } from '../sqlite.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import { emptyIndex } from './index-cache.js'
import { createCursorSource } from './service-sources-cursor.js'
import { refFor } from './project-root.js'

// The Cursor half honors the request's shared inline budget in two more places: the by-id lookup of subagent parents
// (up to 8 levels of database reads) and the orphan agent-transcript scan. Whatever the budget stops is reported as
// deferred (the response is partial) and is picked up by the next request.
const MIN = 60_000
const DAY_MS = 24 * MIN * 60
const made: string[] = []
afterAll(() => { for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true }) })

const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tt-ssc-budget-'))
  made.push(d)
  return d
}
const expired = (): number => Date.now() - 1000
const generous = (): number => Date.now() + 60_000
const resolve = (p: string) => refFor(p)

function makeSource(base: string, stateDb: string, trackingDb: string) {
  const idx = emptyIndex()
  const deps = fixtureDeps({ cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: base })
  const src = createCursorSource({ deps, index: () => idx, markDirty() {}, isExcluded: () => false, inlineBudgetMs: 3000 })
  return { src, idx }
}

describe.skipIf(!isSqliteAvailable())('Cursor source and the shared inline budget', () => {
  const now = Date.now()
  const window = { start: now - DAY_MS, end: now + DAY_MS }

  it('does not look up subagent parents once the budget is gone, says so, and resolves them on the next request', async () => {
    const base = tmp()
    const stateDb = join(base, 'state.vscdb')
    const trackingDb = join(base, 't', 'ai-code-tracking.db')
    buildStateDb(stateDb, [
      { id: 'parent', createdAt: now - 40 * DAY_MS, lastUpdatedAt: now - 40 * DAY_MS + MIN, name: 'Old parent', fsPath: '/fx/proj-a', bubbles: [new Date(now - 40 * DAY_MS).toISOString()] },
      { id: 'sub', createdAt: now - 5 * MIN, lastUpdatedAt: now - MIN, name: 'sub', isSubagent: true, parentId: 'parent', bubbles: [new Date(now - 5 * MIN).toISOString()] },
    ])
    buildTrackingDb(trackingDb, [])
    const { src, idx } = makeSource(base, stateDb, trackingDb)
    const listed = await src.listStale(window.start)
    await src.readStale(listed.stale) // the subagent is indexed; its parent (outside the window) is not
    expect(idx.cursor['sub']).toBeDefined()
    expect(idx.cursor['parent']).toBeUndefined()

    const late = await src.collect(window, resolve, expired())
    expect(idx.cursor['parent']).toBeUndefined()
    expect(late.deferred).toBeGreaterThan(0)

    const next = await src.collect(window, resolve, generous())
    expect(idx.cursor['parent']).toBeDefined()
    expect(next.deferred).toBe(0)
    expect(next.sessions.find((s) => s.sessionId === 'sub')?.project.key).toBe('/fx/proj-a')
  })

  it('stops the orphan transcript scan at the deadline (always making some progress) and finishes on the next request', async () => {
    const base = tmp()
    const stateDb = join(base, 'state.vscdb')
    buildStateDb(stateDb, [])
    buildTrackingDb(join(base, 't', 'ai-code-tracking.db'), [])
    for (const id of ['aaaa1111', 'bbbb2222', 'cccc3333']) {
      const dir = join(base, 'projects', 'fx-proj', 'agent-transcripts')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ role: 'user', message: { content: 'hi' } }) + '\n')
    }
    const { src } = makeSource(base, stateDb, join(base, 't', 'ai-code-tracking.db'))
    const late = await src.collect(window, resolve, expired())
    expect(late.deferred).toBeGreaterThan(0)
    expect(late.sessions.length).toBeGreaterThan(0)
    expect(late.sessions.length).toBeLessThan(3)
    const next = await src.collect(window, resolve, generous())
    expect(next.deferred).toBe(0)
    expect(next.sessions.map((s) => s.sessionId).sort()).toEqual(['aaaa1111', 'bbbb2222', 'cccc3333'])
  })
})
