import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRawDb, type RawDb } from '../__fixtures__/raw-sqlite.js'
import { runCursorTask } from './cursor-task.js'

const FLOOR = '2026-09-01T00:00:00.000Z'
const REQ = (dbPath: string) => ({ kind: 'parse' as const, dbPath, timeFloor: FLOOR })

// Real node:sqlite databases: the outcome of a task must say WHY it failed, never fold a locked or unreadable
// database into "schema mismatch" (which also made an empty result look like a recognised, cacheable one).
describe('runCursorTask outcomes', () => {
  let dir: string
  let path: string
  let writer: RawDb | undefined
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-task-'))
    path = join(dir, 'state.vscdb')
    const db = openRawDb(path)
    db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run('bubbleId:c:1', JSON.stringify({
      type: 2, conversationId: 'c', createdAt: '2026-09-10T12:00:00.000Z', tokenCount: { inputTokens: 10, outputTokens: 5 },
    }))
    db.close()
  })
  afterEach(() => {
    try { writer?.exec('ROLLBACK') } catch { /* no open transaction */ }
    try { writer?.close() } catch { /* closed */ }
    writer = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  it('parses a healthy database', async () => {
    const r = await runCursorTask(REQ(path))
    expect(r.status).toBe('ok')
    expect(r.status === 'ok' && r.calls).toHaveLength(1)
  })

  it('reports a locked database (another connection holds an exclusive lock) as busy, not as a schema mismatch', async () => {
    writer = openRawDb(path)
    writer.exec('BEGIN EXCLUSIVE')
    const r = await runCursorTask(REQ(path))
    expect(r.status).toBe('busy')
    expect(r.status === 'busy' && r.message).toMatch(/locked|busy/i)
    expect((await runCursorTask({ ...REQ(path), kind: 'diagnose' })).status).toBe('busy')
  })

  it('reports a missing file as cannot-open and a file that is not a database as a schema mismatch', async () => {
    expect((await runCursorTask(REQ(join(dir, 'missing.vscdb')))).status).toBe('cannot-open')
    const junk = join(dir, 'junk.vscdb')
    writeFileSync(junk, 'this is not an sqlite database, just text '.repeat(50))
    expect((await runCursorTask(REQ(junk))).status).toBe('schema-mismatch')
    const bare = join(dir, 'bare.vscdb')
    openRawDb(bare).close()
    expect((await runCursorTask(REQ(bare))).status).toBe('schema-mismatch')
  })

  it('a malformed bubble row does not fail the parse; it is counted', async () => {
    const db = openRawDb(path)
    db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run('bubbleId:c:2', '{broken')
    db.close()
    const r = await runCursorTask(REQ(path))
    expect(r.status).toBe('ok')
    expect(r.status === 'ok' && r.calls).toHaveLength(1)
    expect(r.status === 'ok' && r.skippedRows).toBe(1)
  })
})
