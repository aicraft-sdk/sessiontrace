import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService } from './service.js'
import { readClaudeFile } from './sources/claude.js'
import { isSqliteAvailable } from '../sqlite.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { at } from '../__fixtures__/worklog/claude-gen.js'

// Carry-in 1: a request that meets cold (not yet indexed) history spends at most
// the inline budget, says so with partial:true, and the background pass fills the
// cache so a refetch completes.
const MIN = 60_000
const made: string[] = []
let prevTz: string | undefined
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

describe('inline time budget on cold transcripts', () => {
  it('a zero budget reads nothing inline: partial:true, indexing not done, and the fill makes the refetch complete', async () => {
    // The background fill is held at a gate so "not done yet" is observable without racing it.
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => { release = r })
    const gated = async (file: string) => {
      await gate
      return readClaudeFile(file)
    }
    const svc = createWorklogService(fixtureDeps(), { inlineBudgetMs: 0, background: false, readClaude: gated })
    const first = await svc.day('2026-09-30', [])
    expect(first.partial).toBe(true)
    expect(first.projects).toEqual([])
    expect(first.diagnostics.indexing.done).toBe(false)
    expect((await svc.status()).indexing.done).toBe(false)
    release()
    await svc.settled()
    expect((await svc.status()).indexing.done).toBe(true)
    const second = await svc.day('2026-09-30', [])
    expect(second.partial).toBe(false)
    expect(second.activeMs).toBe(70 * MIN)
    svc.close()
  })

  it('the budget can come from the deps (TOKENTRACKER_WORKLOG_BUDGET_MS in the built CLI)', async () => {
    const svc = createWorklogService(fixtureDeps({ inlineBudgetMs: 0 }), { background: false })
    const day = await svc.day('2026-09-30', [])
    expect(day.partial).toBe(true)
    // An explicit collector option still wins (tests and the live harness).
    const own = createWorklogService(fixtureDeps({ inlineBudgetMs: 0 }), { background: false, inlineBudgetMs: 3000 })
    expect((await own.day('2026-09-30', [])).partial).toBe(false)
    svc.close()
    own.close()
  })

  it('a slow transcript read cannot hold the request past the budget', async () => {
    const slow = async (file: string) => {
      await new Promise((r) => setTimeout(r, 400))
      return readClaudeFile(file)
    }
    const svc = createWorklogService(fixtureDeps(), { inlineBudgetMs: 50, background: false, readClaude: slow })
    const t0 = Date.now()
    const first = await svc.day('2026-09-30', [])
    const elapsed = Date.now() - t0
    expect(first.partial).toBe(true)
    expect(elapsed).toBeLessThan(900) // three 400 ms reads in sequence would take >= 1200 ms
    await svc.settled()
    const second = await svc.day('2026-09-30', [])
    expect(second.partial).toBe(false)
    expect(second.activeMs).toBe(70 * MIN)
    svc.close()
  })

  it('a warm persisted index is never partial, even with a zero budget', async () => {
    const deps = fixtureDeps()
    const warm = createWorklogService(deps, { background: false })
    expect((await warm.day('2026-09-30', [])).partial).toBe(false)
    warm.flush()
    warm.close()
    const again = createWorklogService(deps, { inlineBudgetMs: 0, background: false })
    const day = await again.day('2026-09-30', [])
    expect(day.partial).toBe(false)
    expect(day.activeMs).toBe(70 * MIN)
    again.close()
  })

  it('partial is not sticky: with the default background pass the data completes', async () => {
    const svc = createWorklogService(fixtureDeps(), { inlineBudgetMs: 0 })
    await svc.day('2026-09-30', [])
    await svc.settled()
    const done = await svc.day('2026-09-30', [])
    expect(done.partial).toBe(false)
    expect(done.activeMs).toBe(70 * MIN)
    svc.close()
  })

  it.skipIf(!isSqliteAvailable())('Cursor chats left unread by the budget make the response partial too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-wl-budget-'))
    made.push(dir)
    const stateDb = join(dir, 'state.vscdb')
    buildStateDb(stateDb, [{ id: 'c1', createdAt: at('2026-09-30', 11, 0), lastUpdatedAt: at('2026-09-30', 11, 5), name: 'x', fsPath: '/fx/proj-a', bubbles: [new Date(at('2026-09-30', 11, 0)).toISOString()] }])
    const trackingDb = join(dir, 'ai-tracking', 'ai-code-tracking.db')
    buildTrackingDb(trackingDb, [])
    const deps = { cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: dir }
    const svc = createWorklogService(fixtureDeps(deps), { inlineBudgetMs: 0, background: false })
    const day = await svc.day('2026-09-30', [])
    expect(day.partial).toBe(true)
    expect(day.diagnostics.sources.cursor.notes).toContain('1 Cursor chat is still being indexed')
    svc.close()
    const full = await createWorklogService(fixtureDeps(deps), { background: false }).day('2026-09-30', [])
    expect(full.partial).toBe(false)
  })
})
