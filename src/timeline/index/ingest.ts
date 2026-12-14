import { getDb, type DatabaseSyncInstance } from './db.js'
import { defaultTimelineDir, readEvents } from '../store.js'
import { synthesizeClaudeTimeline } from '../synthesize.js'
import type { TimelineEvent } from '../types.js'

// Insert one TimelineEvent into the index. Synchronous because node:sqlite
// DatabaseSyncInstance is synchronous. Idempotent via the events_dedupe unique
// index — duplicates are silently absorbed by INSERT OR IGNORE.
//
// The optional `db` arg is for tests; in production callers pass the
// singleton via getDb().
const INSERT_SQL = `
INSERT OR IGNORE INTO events (
  ts, session_id, project_id, cwd, hook_type,
  tool_name, tool_use_id, uuid, parent_uuid, is_sidechain,
  agent_id, prompt, tool_input, tool_output, duration_ms,
  tokens_in, tokens_out, tokens_json, session_source, tool_output_bytes
) VALUES (
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?
)
`

// FIX-3 (Phase 01 review): cache the prepared INSERT statement per-DB. Without
// this, every ingestEvent() call re-prepares the same statement — quadratic-ish
// overhead under hook-handler hot-path load. WeakMap so closing the DB doesn't
// hold the statement alive.
type StatementInstance = ReturnType<DatabaseSyncInstance['prepare']>
const insertStmtCache = new WeakMap<DatabaseSyncInstance, StatementInstance>()
function getInsertStmt(db: DatabaseSyncInstance): StatementInstance {
  let stmt = insertStmtCache.get(db)
  if (!stmt) {
    stmt = db.prepare(INSERT_SQL)
    insertStmtCache.set(db, stmt)
  }
  return stmt
}

function tokensIn(t?: TimelineEvent['tokens']): number | null {
  if (!t) return null
  // Sum all input-side fields (input + cacheRead + cacheWrite). Output
  // tokens are intentionally NOT mixed in — they live in tokens_out.
  const i = (t.input ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
  return i > 0 ? i : null
}

function tokensOut(t?: TimelineEvent['tokens']): number | null {
  if (!t) return null
  return t.output ?? null
}

function tokensJson(t?: TimelineEvent['tokens']): string | null {
  if (!t) return null
  try { return JSON.stringify(t) } catch { return null }
}

export function ingestEvent(event: TimelineEvent, db: DatabaseSyncInstance = getDb()): void {
  const stmt = getInsertStmt(db)
  stmt.run(
    event.ts,
    event.sessionId ?? '',
    event.projectId ?? '',
    event.cwd ?? '',
    event.hookType,
    event.toolName ?? null,
    event.toolUseId ?? null,
    event.uuid ?? null,
    event.parentUuid ?? null,
    event.isSidechain ? 1 : 0,
    event.agentId ?? null,
    event.prompt ?? null,
    event.toolInput ?? null,
    event.toolOutput ?? null,
    event.durationMs ?? null,
    tokensIn(event.tokens),
    tokensOut(event.tokens),
    tokensJson(event.tokens),
    event.sessionSource ?? null,
    event.toolOutputBytes ?? 0,
  )
}

type BackfillResult = { inserted: number; skipped: number; durationMs: number }

// Insert many events under a single transaction with batched commits.
// Returns inserted/skipped counts based on changes() per row — INSERT OR
// IGNORE returns 0 changes when the dedupe index hits.
function ingestBatch(events: TimelineEvent[], db: DatabaseSyncInstance): { inserted: number; skipped: number } {
  let inserted = 0
  let skipped = 0
  // Reuse the cached prepared statement (FIX-3) — backfill paths benefit too.
  const stmt = getInsertStmt(db)
  const BATCH = 1000
  let inTxn = false
  for (let i = 0; i < events.length; i++) {
    if (i % BATCH === 0) {
      if (inTxn) {
        db.exec('COMMIT')
        inTxn = false
      }
      db.exec('BEGIN')
      inTxn = true
    }
    const e = events[i]!
    const result = stmt.run(
      e.ts,
      e.sessionId ?? '',
      e.projectId ?? '',
      e.cwd ?? '',
      e.hookType,
      e.toolName ?? null,
      e.toolUseId ?? null,
      e.uuid ?? null,
      e.parentUuid ?? null,
      e.isSidechain ? 1 : 0,
      e.agentId ?? null,
      e.prompt ?? null,
      e.toolInput ?? null,
      e.toolOutput ?? null,
      e.durationMs ?? null,
      tokensIn(e.tokens),
      tokensOut(e.tokens),
      tokensJson(e.tokens),
      e.sessionSource ?? null,
      e.toolOutputBytes ?? 0,
    )
    if (Number(result.changes) > 0) inserted++
    else skipped++
  }
  if (inTxn) db.exec('COMMIT')
  return { inserted, skipped }
}

export async function backfillFromJsonl(
  options: { root?: string; db?: DatabaseSyncInstance } = {},
): Promise<BackfillResult> {
  const start = Date.now()
  const db = options.db ?? getDb()
  const events = await readEvents(options.root ?? defaultTimelineDir())
  const { inserted, skipped } = ingestBatch(events, db)
  return { inserted, skipped, durationMs: Date.now() - start }
}

export async function backfillFromSynth(
  options: { db?: DatabaseSyncInstance } = {},
): Promise<BackfillResult> {
  const start = Date.now()
  const db = options.db ?? getDb()
  const events = await synthesizeClaudeTimeline()
  const { inserted, skipped } = ingestBatch(events, db)
  return { inserted, skipped, durationMs: Date.now() - start }
}
