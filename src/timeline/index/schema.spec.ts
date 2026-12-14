import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { migrate, openDb } from './db.js'

// vitest runs in node 22+ for the SQLite suite (see package.json engines).
// Test imports `node:sqlite` only for the smoke test below to confirm the
// module is reachable; the production code uses createRequire to bypass
// tsup/esbuild's `node:` URL stripping.
import { createRequire } from 'node:module'
const nodeRequire = createRequire(import.meta.url)
const { DatabaseSync } = nodeRequire('node:sqlite') as { DatabaseSync: unknown }

let root: string
let dbPath: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sqlite-schema-test-'))
  dbPath = join(root, 'index.sqlite')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('schema migration', () => {
  it('creates events table with required columns on first run', () => {
    const db = openDb(dbPath)
    const cols = db.prepare(`PRAGMA table_info(events)`).all() as Array<{ name: string }>
    const colNames = new Set(cols.map((c) => c.name))
    const required = [
      'ts',
      'session_id',
      'project_id',
      'cwd',
      'hook_type',
      'tool_name',
      'tool_use_id',
      'parent_uuid',
      'is_sidechain',
      'agent_id',
      'prompt',
      'tool_input',
      'tool_output',
      'duration_ms',
      'tokens_in',
      'tokens_out',
    ]
    for (const c of required) {
      expect(colNames.has(c), `expected column ${c}`).toBe(true)
    }
    db.close()
  })

  it('is idempotent: running migrate() twice produces no diff', () => {
    const db = openDb(dbPath)
    const userVersionAfterFirst = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    // Run migrate again on the same db
    migrate(db)
    const userVersionAfterSecond = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(userVersionAfterSecond).toBe(userVersionAfterFirst)
    expect(userVersionAfterSecond).toBeGreaterThanOrEqual(1)
    db.close()
  })

  it('enables WAL journal mode on opened connection', () => {
    const db = openDb(dbPath)
    const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
    // WAL is the expected mode but in-memory or :memory: would be 'memory';
    // for a file-backed DB it should be 'wal'.
    expect(row.journal_mode.toLowerCase()).toBe('wal')
    db.close()
  })

  it('creates required indices', () => {
    const db = openDb(dbPath)
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events'`).all() as Array<{ name: string }>
    const names = idx.map((r) => r.name)
    // We expect indices covering session_id+ts, project_id+ts, tool_name, hook_type, ts.
    const has = (substr: string) => names.some((n) => n.includes(substr))
    expect(has('session')).toBe(true)
    expect(has('project')).toBe(true)
    expect(has('tool_name')).toBe(true)
    expect(has('hook_type')).toBe(true)
    expect(has('ts')).toBe(true)
    db.close()
  })

  it('persists schema across reopens (file-backed)', () => {
    const first = openDb(dbPath)
    first.close()
    const second = openDb(dbPath)
    // events table still exists
    const row = second.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='events'`).get() as { name?: string } | undefined
    expect(row?.name).toBe('events')
    second.close()
  })

  // Sanity: DatabaseSync is the constructor we're depending on.
  it('uses node:sqlite DatabaseSync (smoke)', () => {
    expect(typeof DatabaseSync).toBe('function')
  })
})
