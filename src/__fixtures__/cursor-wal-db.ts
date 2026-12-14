import { statSync } from 'node:fs'
import { join } from 'node:path'
import { openRawDb, type RawDb } from './raw-sqlite.js'

// A REAL node:sqlite database in WAL mode that looks like Cursor's state.vscdb. SQLite deletes the -wal file when
// the last connection closes, so the writer connection stays open until close() and auto-checkpointing is off:
// every row inserted after the initial checkpoint lives ONLY in the -wal file (the main file is not touched).

export type FileStat = { size: number; mtimeMs: number } | null

export type CursorWalDb = {
  path: string
  /** Inserts a raw key/value row (committed at once). */
  put(key: string, value: string): void
  /** Inserts one assistant bubble with token usage, created at 2026-10-03T10:00:<n>Z (n < 60). */
  addUsage(n: number): void
  /** Deletes the bubble row inserted as number n (usage or user bubble). */
  deleteUsage(n: number): void
  /** Inserts one user bubble (type 1, no token usage): not a Cursor call. */
  addUserBubble(n: number): void
  /**
   * Moves everything written so far into the main file. TRUNCATE (default) also empties the -wal file; PASSIVE changes
   * the main file and leaves the -wal as it is; RESTART lets the next commit overwrite the -wal from its start, so
   * its size stays the same (a recycled WAL). No effect in a DELETE-journal database.
   */
  checkpoint(mode?: 'TRUNCATE' | 'PASSIVE' | 'RESTART'): void
  main(): FileStat
  wal(): FileStat
  /** Closes the writer (idempotent). The last connection closing checkpoints the database and deletes the -wal file. */
  close(): void
}

const stat = (p: string): FileStat => {
  try {
    const s = statSync(p)
    return { size: s.size, mtimeMs: s.mtimeMs }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

const createdAt = (n: number): string => `2026-10-03T10:00:${String(n).padStart(2, '0')}.000Z`

function bubble(type: 1 | 2, n: number): string {
  return JSON.stringify({
    type,
    conversationId: 'conv-wal',
    createdAt: createdAt(n),
    text: type === 2 ? 'assistant reply' : 'user question',
    tokenCount: type === 2 ? { inputTokens: 100, outputTokens: 50 } : { inputTokens: 0, outputTokens: 0 },
    modelInfo: { modelName: 'claude-sonnet-4-5' },
  })
}

/**
 * Creates `<dir>/<name>` with the cursorDiskKV table, in WAL mode (or the DELETE journal mode, where every commit
 * rewrites the main file in place), with the initial schema checkpointed into the main file.
 */
export function createCursorWalDb(dir: string, name = 'state.vscdb', journal: 'wal' | 'delete' = 'wal'): CursorWalDb {
  const path = join(dir, name)
  const raw: RawDb = openRawDb(path)
  raw.exec(journal === 'wal' ? 'PRAGMA journal_mode=WAL' : 'PRAGMA journal_mode=DELETE')
  raw.exec('PRAGMA wal_autocheckpoint=0')
  raw.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  const put = (key: string, value: string): void => {
    raw.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, value)
  }
  const checkpoint = (mode: 'TRUNCATE' | 'PASSIVE' | 'RESTART' = 'TRUNCATE'): void => raw.exec(`PRAGMA wal_checkpoint(${mode})`)
  let closed = false
  checkpoint()
  return {
    path,
    put,
    addUsage: (n) => put(`bubbleId:conv-wal:${String(n).padStart(4, '0')}`, bubble(2, n)),
    addUserBubble: (n) => put(`bubbleId:conv-wal:${String(n).padStart(4, '0')}`, bubble(1, n)),
    deleteUsage: (n) => { raw.prepare('DELETE FROM cursorDiskKV WHERE key = ?').run(`bubbleId:conv-wal:${String(n).padStart(4, '0')}`) },
    checkpoint,
    main: () => stat(path),
    wal: () => stat(`${path}-wal`),
    close: () => {
      if (closed) return
      closed = true
      raw.close()
    },
  }
}
