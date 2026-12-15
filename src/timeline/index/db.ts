// We import `node:sqlite` via createRequire to bypass tsup/esbuild's
// rewriting of `node:` URLs. Esbuild strips `node:` from imports during
// bundling, then tries to resolve `sqlite` as a real npm package and
// fails at runtime. createRequire forwards the verbatim specifier to
// Node's built-in resolver, which understands `node:sqlite`.
//
// IMPORTANT: the createRequire call is DEFERRED to first openDb()
// invocation. Eager resolution at module load crashes on Node 20 with
// ERR_UNKNOWN_BUILTIN_MODULE because `node:sqlite` was added in Node
// 22.5+. Claude Code spawns hooks via `node` from PATH (often Node 20),
// so a top-level require would take down the entire CLI before the
// hook-handler's try/catch around ingestEvent() could absorb it. By
// deferring to openDb(), the failure becomes a synchronous throw inside
// the try/catch boundary in src/commands/hook-handler.ts:46-50,
// preserving the capture-never-fails contract on older Node.
import { createRequire } from 'node:module'
import { dirname, join } from 'path'
import { mkdirSync } from 'fs'
import { homeDir } from '../../paths.js'
import { readEnv } from '../../env-names.js'

// Minimal type contract for the bits of DatabaseSync we use. Mirrors the
// node:sqlite typings without re-exporting the whole module's surface.
type StatementInstance = {
  run: (...params: unknown[]) => { changes: number | bigint; lastInsertRowid: number | bigint }
  get: (...params: unknown[]) => unknown
  all: (...params: unknown[]) => unknown[]
}
export type DatabaseSyncInstance = {
  prepare: (sql: string) => StatementInstance
  exec: (sql: string) => void
  close: () => void
}

// Memoized accessor for `node:sqlite`'s DatabaseSync constructor. The
// require call is deferred until the first openDb() invocation so that
// merely IMPORTING this module is safe on Node 20 (where node:sqlite
// does not exist). The resulting throw on Node 20 is synchronous and
// is caught by the hook-handler's try/catch around ingestEvent().
type DatabaseSyncCtor = new (path: string) => DatabaseSyncInstance
let cachedDatabaseSync: DatabaseSyncCtor | null = null
function loadDatabaseSync(): DatabaseSyncCtor {
  if (cachedDatabaseSync !== null) return cachedDatabaseSync
  const nodeRequire = createRequire(import.meta.url)
  const mod = nodeRequire('node:sqlite') as { DatabaseSync: DatabaseSyncCtor }
  cachedDatabaseSync = mod.DatabaseSync
  return cachedDatabaseSync
}

// Default index path. Override with TOKENTRACKER_INDEX_DB for tests.
export function defaultIndexDbPath(): string {
  return readEnv('INDEX_DB')
    ?? join(homeDir('the timeline index'), '.claude', 'state', 'context-timeline', 'index.sqlite')
}

// Schema embedded as a string so tsup bundles it (no runtime fs lookup of
// schema.sql). The .sql file in this directory is the source-of-truth for
// reviewers; this constant is generated from it manually for v1.
//
// Migration ladder uses PRAGMA user_version. v1 = initial schema. To add a
// future v2, append { version: 2, sql: '...' } to MIGRATIONS — never edit
// existing entries.
const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS events (
  ts            TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  cwd           TEXT NOT NULL,
  hook_type     TEXT NOT NULL,
  tool_name     TEXT,
  tool_use_id   TEXT,
  uuid          TEXT,
  parent_uuid   TEXT,
  is_sidechain  INTEGER NOT NULL DEFAULT 0,
  agent_id      TEXT,
  prompt        TEXT,
  tool_input    TEXT,
  tool_output   TEXT,
  duration_ms   INTEGER,
  tokens_in     INTEGER,
  tokens_out    INTEGER,
  tokens_json   TEXT,
  session_source TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe
  ON events (
    session_id,
    hook_type,
    ifnull(tool_use_id, ''),
    ts,
    ifnull(uuid, '')
  );

CREATE INDEX IF NOT EXISTS events_session_ts ON events (session_id, ts);
CREATE INDEX IF NOT EXISTS events_project_ts ON events (project_id, ts);
CREATE INDEX IF NOT EXISTS events_tool_name  ON events (tool_name);
CREATE INDEX IF NOT EXISTS events_hook_type  ON events (hook_type);
CREATE INDEX IF NOT EXISTS events_ts         ON events (ts);
`

// v2 — sessions summary table for tag filter (Phase 02).
// Tags stored as JSON array string (`["refactor","bugfix"]`). The JSON
// store at ~/.config/sessiontrace/sessions.json is canonical; this is a
// denormalized snapshot for fast filter (LIKE on the tags column for
// simple cases is sufficient — no separate index needed).
const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  tags       TEXT,
  note       TEXT,
  tagged_at  TEXT,
  updated_at TEXT
);
`

// v3 — tool_output_bytes column for mega_output anomaly detector (Phase 06).
// Non-destructive ALTER TABLE: existing rows get 0 (correct default — unknown).
// New events flowing through ingest.ts get the real byte count captured
// before cleanField() truncation. No reindex required for old events.
const SCHEMA_V3 = `
ALTER TABLE events ADD COLUMN tool_output_bytes INTEGER NOT NULL DEFAULT 0;
`

type Migration = { version: number; sql: string }
const MIGRATIONS: Migration[] = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: SCHEMA_V2 },
  { version: 3, sql: SCHEMA_V3 },
]
// FIX-8 (Phase 01 review): track the highest migration version this binary
// knows about. If the on-disk DB advertises a higher user_version, the user
// is running an older binary against a newer index — fail loudly with a
// recovery hint instead of silently skipping migrations.
const MAX_KNOWN_VERSION: number = MIGRATIONS.reduce((m, x) => Math.max(m, x.version), 0)

// One-shot suppression of node:sqlite ExperimentalWarning. We do this once
// per process at module load, narrowly scoped to that single warning name +
// substring, so other warnings still surface. We re-emit any unrelated
// warning to preserve normal Node behaviour.
let warningSuppressionInstalled = false
function installWarningSuppression(): void {
  if (warningSuppressionInstalled) return
  warningSuppressionInstalled = true
  // Save existing listeners and route through our filter.
  const existing = process.listeners('warning')
  process.removeAllListeners('warning')
  process.on('warning', (w: NodeJS.ErrnoException & { name?: string; message?: string }) => {
    if (w?.name === 'ExperimentalWarning' && typeof w.message === 'string' && w.message.includes('SQLite')) {
      return
    }
    for (const fn of existing) (fn as (w: unknown) => void)(w)
  })
}

export function migrate(db: DatabaseSyncInstance): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
  let current = row.user_version
  // FIX-8 (Phase 01 review): refuse to operate on an index from a future
  // binary. Better to hard-fail with a recovery hint than to silently no-op
  // (which would leave the user staring at an empty dashboard).
  if (current > MAX_KNOWN_VERSION) {
    throw new Error(
      `SQLite index is at version ${current} but this sessiontrace binary only supports up to ${MAX_KNOWN_VERSION}. Run \`sessiontrace reindex --full\` to recover.`,
    )
  }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue
    if (m.version === 3) {
      // v3 adds a column via ALTER TABLE. If a previous process crashed after
      // the ALTER TABLE but before the PRAGMA user_version write, the column
      // already exists and the ALTER TABLE would throw "duplicate column name".
      // Guard against that idempotently so startup succeeds.
      try {
        db.exec('ALTER TABLE events ADD COLUMN tool_output_bytes INTEGER NOT NULL DEFAULT 0')
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes('duplicate column')) throw e
      }
      db.exec('PRAGMA user_version = 3')
    } else {
      db.exec(m.sql)
      db.exec(`PRAGMA user_version = ${m.version}`)
    }
    current = m.version
  }
}

// Open (or create) a SQLite DB at the given path, run migrations, set WAL.
// The DB is file-backed so multiple processes (CLI + dashboard) can read
// concurrently. WAL mode is required for safe concurrent reads while a
// hook handler is appending.
export function openDb(path: string = defaultIndexDbPath()): DatabaseSyncInstance {
  installWarningSuppression()
  // Ensure parent directory exists; otherwise DatabaseSync throws SQLITE_CANTOPEN.
  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {
    // ignore — db open will surface a clearer error if the path is unusable
  }
  const DatabaseSync = loadDatabaseSync()
  const db = new DatabaseSync(path)
  // WAL must be set BEFORE any schema work so the journal file is created
  // in the right mode from the start.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL') // safe under WAL; faster than FULL
  migrate(db)
  return db
}

// Lazy singleton for the default path. Tests pass an explicit path to
// openDb() instead so each test has its own isolated DB.
//
// FIX-6 (Phase 01 review): cache open failures for 60s so a permanent failure
// (read-only fs, EACCES, parent path not a dir, etc.) doesn't pay the open
// cost on every hook fire. The hook-handler's outer try/catch absorbs the
// throw, so the capture-never-fails contract is preserved.
let singleton: DatabaseSyncInstance | null = null
let openFailedAt: number | null = null
let lastOpenError: Error | null = null
const FAIL_BACKOFF_MS = 60_000
export function getDb(): DatabaseSyncInstance {
  if (singleton) return singleton
  if (openFailedAt !== null && Date.now() - openFailedAt < FAIL_BACKOFF_MS) {
    const reason = lastOpenError ? lastOpenError.message : 'unknown error'
    throw new Error(`SQLite index recently failed to open; backing off (${reason})`)
  }
  try {
    singleton = openDb(defaultIndexDbPath())
    openFailedAt = null
    lastOpenError = null
    return singleton
  } catch (err) {
    openFailedAt = Date.now()
    lastOpenError = err as Error
    throw err
  }
}

export function resetSingletonForTesting(): void {
  if (singleton) {
    try { singleton.close() } catch { /* ignore */ }
  }
  singleton = null
  openFailedAt = null
  lastOpenError = null
}
