import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRawDb } from '../__fixtures__/raw-sqlite.js'
import { createCursorProvider } from './cursor.js'
import { runCursorTask } from './cursor-task.js'
import type { CursorRunner } from './cursor-runner.js'
import type { ParsedProviderCall } from './types.js'

// A row of valid JSON with an odd type (numeric conversationId, "inputTokens":"100") used to produce a call the cache
// validator rejects, so the cache file never hit again and every refresh re-parsed the database.
describe('wrong-typed rows do not defeat the cache', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-types-'))
    dbPath = join(dir, 'state.vscdb')
    const db = openRawDb(dbPath)
    db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    const put = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
    const at = (n: number) => new Date(Date.UTC(2026, 9, 1, 12, 0, n)).toISOString()
    put.run('bubbleId:c:1', JSON.stringify({ type: 2, conversationId: 7, createdAt: at(1), tokenCount: { inputTokens: '100', outputTokens: '50' } }))
    put.run('bubbleId:c:2', JSON.stringify({ type: 2, conversationId: 'ok', createdAt: at(2), tokenCount: { inputTokens: 3, outputTokens: 4 } }))
    db.close()
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('the second parse of an unchanged database is a cache hit', async () => {
    let runs = 0
    const runner: CursorRunner = async (req) => { runs++; return runCursorTask(req) }
    const now = () => Date.UTC(2026, 9, 3, 12)
    const drain = async (): Promise<ParsedProviderCall[]> => {
      const p = createCursorProvider(dbPath, { runner, cacheDir: join(dir, 'cache'), now })
      const out: ParsedProviderCall[] = []
      for await (const c of p.createSessionParser({ path: dbPath, project: 'cursor', provider: 'cursor' }, new Set()).parse()) out.push(c)
      return out
    }
    const first = await drain()
    expect(first.map((c) => [c.sessionId, c.inputTokens, c.outputTokens]).sort()).toEqual([['7', 100, 50], ['ok', 3, 4]])
    const second = await drain()
    expect(runs).toBe(1)
    expect(second.map((c) => c.deduplicationKey).sort()).toEqual(first.map((c) => c.deduplicationKey).sort())
  })
})
