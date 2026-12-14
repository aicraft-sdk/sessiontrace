import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService } from './service.js'
import { appendEvent } from './store.js'
import { isSqliteAvailable } from '../sqlite.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { at, newClaudeDir, writeTranscript } from '../__fixtures__/worklog/claude-gen.js'

// Carry-in: an excluded project is counted once however many sources saw it.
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

describe.skipIf(!isSqliteAvailable())('excludedProjects counts distinct project keys', () => {
  it('one project excluded in Claude, Cursor and the report log counts once; a second one makes two', async () => {
    const claude = newClaudeDir(made)
    writeTranscript(claude, '/gen/secret', 's1', [at('2026-09-30', 9, 0)])
    writeTranscript(claude, '/gen/other', 'o1', [at('2026-09-30', 10, 0)])
    const dir = mkdtempSync(join(tmpdir(), 'tt-wl-excl-'))
    made.push(dir)
    const stateDb = join(dir, 'state.vscdb')
    const trackingDb = join(dir, 'ai-tracking', 'ai-code-tracking.db')
    const iso = (h: number) => new Date(at('2026-09-30', h, 0)).toISOString()
    buildStateDb(stateDb, [
      { id: 'c1', createdAt: at('2026-09-30', 11, 0), lastUpdatedAt: at('2026-09-30', 11, 5), name: 'x', fsPath: '/gen/secret', bubbles: [iso(11)] },
      { id: 'c2', createdAt: at('2026-09-30', 12, 0), lastUpdatedAt: at('2026-09-30', 12, 5), name: 'y', fsPath: '/gen/other', bubbles: [iso(12)] },
    ])
    buildTrackingDb(trackingDb, [])
    const reportLogFile = join(dir, 'events.jsonl')
    for (const [id, path] of [['t1', '/gen/secret'], ['t2', '/gen/other']] as const) {
      await appendEvent(reportLogFile, {
        taskID: id, timestamp: iso(13), kind: 'task.started', project: { name: 'p', path }, taskTitle: 'r', source: { tool: 'claude' },
      })
    }
    const base = { claudeDir: claude, cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: dir, reportLogFile }
    const one = await createWorklogService(fixtureDeps({ ...base, excludePaths: ['/gen/secret'] })).day('2026-09-30', [])
    expect(one.diagnostics.excludedProjects).toBe(1)
    const two = await createWorklogService(fixtureDeps({ ...base, excludePaths: ['/gen/secret', '/gen/other'] })).day('2026-09-30', [])
    expect(two.diagnostics.excludedProjects).toBe(2)
  })
})
