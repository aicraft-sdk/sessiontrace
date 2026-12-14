import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

// Fixture SQLite builders for the Cursor source specs (plan Task 3.1). The
// shapes mirror the real `state.vscdb` / `ai-code-tracking.db` tables, but only
// the columns the work log reads. Every DB lives in a caller-provided temp dir.

type FixtureDb = {
  exec(sql: string): void
  prepare(sql: string): { run(...params: unknown[]): void }
  close(): void
}

function open(path: string): FixtureDb {
  mkdirSync(dirname(path), { recursive: true })
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => FixtureDb }
  return new DatabaseSync(path)
}

export interface FixtureComposer {
  id: string
  createdAt: number
  lastUpdatedAt: number
  name?: string | null
  fsPath?: string | null
  isSubagent?: boolean
  parentId?: string | null
  /** Raw bubble `createdAt` values (ISO string, seconds or ms number, or null for a bubble without one). */
  bubbles?: Array<string | number | null>
}

export interface FixtureHash { conversationId: string; timestamp: number | string | null; fileName: string }
export interface FixtureSummary { conversationId: string; title: string }

export function buildStateDb(path: string, composers: FixtureComposer[], opts: { headers?: boolean } = {}): void {
  const db = open(path)
  db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  if (opts.headers !== false) {
    db.exec('CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, createdAt INTEGER, lastUpdatedAt INTEGER, isSubagent INTEGER, value TEXT)')
  }
  const kv = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
  // One transaction for all rows: an autocommit per row is an fsync per row, which takes minutes on a slow-disk CI runner.
  db.exec('BEGIN')
  for (const c of composers) {
    const meta: Record<string, unknown> = {}
    if (c.name !== undefined) meta['name'] = c.name
    if (c.fsPath) meta['workspaceIdentifier'] = { uri: { fsPath: c.fsPath } }
    if (c.parentId) meta['subagentInfo'] = { parentComposerId: c.parentId }
    if (opts.headers !== false) {
      db.prepare('INSERT INTO composerHeaders (composerId, createdAt, lastUpdatedAt, isSubagent, value) VALUES (?, ?, ?, ?, ?)')
        .run(c.id, c.createdAt, c.lastUpdatedAt, c.isSubagent ? 1 : 0, JSON.stringify(meta))
    } else {
      kv.run(`composerData:${c.id}`, JSON.stringify({ ...meta, createdAt: c.createdAt, lastUpdatedAt: c.lastUpdatedAt }))
    }
    ;(c.bubbles ?? []).forEach((b, i) => {
      // `text` is private content: it is present in the fixture so a leaking query would show up.
      kv.run(`bubbleId:${c.id}:b${i}`, JSON.stringify({ ...(b === null ? {} : { createdAt: b }), text: 'PRIVATE-BUBBLE-TEXT', richText: 'PRIVATE-RICH' }))
    })
  }
  db.exec('COMMIT')
  db.close()
}

export function buildTrackingDb(path: string, hashes: FixtureHash[], summaries: FixtureSummary[] = []): void {
  const db = open(path)
  db.exec('CREATE TABLE ai_code_hashes (hash TEXT PRIMARY KEY, source TEXT, fileName TEXT, conversationId TEXT, timestamp INTEGER, createdAt INTEGER NOT NULL, tracked_file_content TEXT)')
  db.exec('CREATE INDEX idx_ai_code_hashes_createdAt ON ai_code_hashes(createdAt)')
  db.exec('CREATE TABLE conversation_summaries (conversationId TEXT PRIMARY KEY, title TEXT, updatedAt INTEGER NOT NULL)')
  db.exec('BEGIN') // one transaction, see buildStateDb
  hashes.forEach((h, i) => {
    const ts = typeof h.timestamp === 'number' ? h.timestamp : 0
    db.prepare('INSERT INTO ai_code_hashes (hash, source, fileName, conversationId, timestamp, createdAt, tracked_file_content) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`h${i}`, 'composer', h.fileName, h.conversationId, h.timestamp, ts, 'PRIVATE-FILE-CONTENT')
  })
  for (const s of summaries) {
    db.prepare('INSERT INTO conversation_summaries (conversationId, title, updatedAt) VALUES (?, ?, ?)').run(s.conversationId, s.title, 1)
  }
  db.exec('COMMIT')
  db.close()
}

/** Runs raw SQL against a fixture DB (schema surgery: NULL columns, dropped columns, odd rows). */
export function execSql(path: string, sql: string): void {
  const db = open(path)
  db.exec(sql)
  db.close()
}
