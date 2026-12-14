import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openDb, migrate, type DatabaseSyncInstance } from './db.js'
import { sessionsForTags } from './query.js'

let root: string
let dbPath: string
let db: DatabaseSyncInstance

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'migrate-v2-test-'))
  dbPath = join(root, 'index.sqlite')
})

afterEach(() => {
  try { db?.close() } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true })
})

describe('migration v2 — sessions summary table', () => {
  it('openDb creates sessions table on a fresh DB', () => {
    db = openDb(dbPath)
    // Insert + read back to prove the table exists with the expected shape.
    const insert = db.prepare(`
      INSERT INTO sessions (session_id, tags, note, tagged_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    insert.run('sess-1', JSON.stringify(['refactor', 'bugfix']), 'a note', '2026-04-27T12:00:00Z', '2026-04-27T12:00:00Z')
    const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('sess-1') as
      | { session_id: string; tags: string; note: string | null; tagged_at: string; updated_at: string }
      | undefined
    expect(row).toBeDefined()
    expect(row!.session_id).toBe('sess-1')
    expect(JSON.parse(row!.tags)).toEqual(['refactor', 'bugfix'])
  })

  it('migration v2 is idempotent — calling migrate twice does not throw', () => {
    db = openDb(dbPath)
    expect(() => migrate(db)).not.toThrow()
    // Confirm version is at least 2 (not regressed to 0). Version advances
    // as new phases add migrations (currently 3 with Phase 06 tool_output_bytes).
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(row.user_version).toBeGreaterThanOrEqual(2)
  })

  it('user_version is at least 2 after openDb', () => {
    db = openDb(dbPath)
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(row.user_version).toBeGreaterThanOrEqual(2)
  })
})

describe('sessionsForTags query helper', () => {
  it('returns empty array when no sessions are tagged', () => {
    db = openDb(dbPath)
    const result = sessionsForTags({}, db)
    expect(result).toEqual([])
  })

  it('returns all tagged sessions when no tag filter is supplied', () => {
    db = openDb(dbPath)
    const insert = db.prepare(`
      INSERT INTO sessions (session_id, tags, note, tagged_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    insert.run('A', JSON.stringify(['refactor']), null, '2026-04-27T12:00:00Z', '2026-04-27T12:00:00Z')
    insert.run('B', JSON.stringify(['bugfix', 'feature']), 'note B', '2026-04-27T12:00:00Z', '2026-04-27T12:00:00Z')
    const result = sessionsForTags({}, db).sort((x, y) => x.sessionId.localeCompare(y.sessionId))
    expect(result.length).toBe(2)
    expect(result[0]!.sessionId).toBe('A')
    expect(result[0]!.tags).toEqual(['refactor'])
    expect(result[1]!.sessionId).toBe('B')
    expect(result[1]!.tags.sort()).toEqual(['bugfix', 'feature'])
    expect(result[1]!.note).toBe('note B')
  })

  it('filters to sessions with at least one matching tag', () => {
    db = openDb(dbPath)
    const insert = db.prepare(`
      INSERT INTO sessions (session_id, tags, note, tagged_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    insert.run('A', JSON.stringify(['refactor']), null, '2026-04-27T12:00:00Z', '2026-04-27T12:00:00Z')
    insert.run('B', JSON.stringify(['bugfix']), null, '2026-04-27T12:00:00Z', '2026-04-27T12:00:00Z')
    insert.run('C', JSON.stringify(['refactor', 'feature']), null, '2026-04-27T12:00:00Z', '2026-04-27T12:00:00Z')
    const result = sessionsForTags({ tags: ['refactor'] }, db).sort((x, y) => x.sessionId.localeCompare(y.sessionId))
    const ids = result.map((r) => r.sessionId)
    expect(ids).toEqual(['A', 'C'])
  })
})
