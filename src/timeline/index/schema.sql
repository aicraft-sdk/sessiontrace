-- tokentracker timeline SQLite index schema
-- JSONL stays canonical; this index is derived and can be rebuilt from disk.
-- Migrations advance via PRAGMA user_version. Each migration is idempotent
-- (CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS) and never destructive.
--
-- v1 — initial schema:
--   * events table covering every TimelineEvent field plus tokens_json for
--     full-fidelity round-trip of the tokens sub-object.
--   * Indices for common access patterns (session+ts, project+ts, tool, hook, ts).
--
-- v2 — sessions summary table for tag filter (Phase 02):
--   * sessions table keyed by session_id with denormalized tag snapshot.
--   * Tags stored as a JSON array string. JSON canonical at
--     ~/.config/tokentracker/sessions.json — this table is a fast-filter
--     mirror. LIKE on the tags column is sufficient for simple filters;
--     no separate index needed.

CREATE TABLE IF NOT EXISTS events (
  -- Composite identity. uuid is nullable (synthesized rows from the
  -- transcript carry one; live hook events do not), tool_use_id is nullable
  -- on Stop / SessionStart. We use ifnull(...,'') in the unique index so
  -- duplicates collapse safely without violating NOT NULL.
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
  -- Token-fidelity column: store the JSON-encoded tokens object verbatim.
  -- tokens_in / tokens_out are convenience extracts for fast filter/sort
  -- without a JSON parse on every row.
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

-- v2: sessions summary table (Phase 02).
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  tags       TEXT,
  note       TEXT,
  tagged_at  TEXT,
  updated_at TEXT
);

-- v3: tool_output_bytes column for mega_output anomaly detector (Phase 06).
-- Non-destructive ALTER TABLE — existing rows default to 0. New events
-- get the real byte size captured before cleanField() truncation in ingest.ts.
ALTER TABLE events ADD COLUMN tool_output_bytes INTEGER NOT NULL DEFAULT 0;
