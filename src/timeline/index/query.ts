import { getDb, type DatabaseSyncInstance } from './db.js'
import type { TimelineEvent, HookType } from '../types.js'

// All filter inputs flow through parameterized statements — no string
// concatenation of user-supplied values. Variable-length lists (sessions,
// tools) are handled by generating the same number of `?` placeholders
// as input items, then passing the values as separate parameters.

export type EventFilter = {
  since?: string
  until?: string
  /**
   * Exclusive upper bound (`ts < untilExclusive`), additive alongside the
   * existing inclusive `until` (`ts <= until`). Added for the `holdout`
   * command's non-overlapping control/treatment window split — does not
   * change `until`'s existing inclusive semantics for any other caller.
   * (REM-FIX, silent-failure-hunter finding, commits a96c197/eb6f094.)
   */
  untilExclusive?: string
  sessions?: string[]
  tools?: string[]
  /**
   * Heuristic: when true, restricts results to events whose tool_output
   * starts with the literal prefix "Error:". This matches Claude Code's
   * documented error shape for tool_result content. It is intentionally
   * stricter than a generic "%Error%" substring match to avoid false
   * positives like "NotFoundError handled" or "No Error reported".
   * (FIX-4, Phase 01 review.)
   */
  errorsOnly?: boolean
  search?: string
  limit?: number
  /** Sort order by ts before LIMIT applies (default 'asc'). 'desc' returns the newest matches first. */
  order?: 'asc' | 'desc'
}

type Row = {
  ts: string
  session_id: string
  project_id: string
  cwd: string
  hook_type: string
  tool_name: string | null
  tool_use_id: string | null
  uuid: string | null
  parent_uuid: string | null
  is_sidechain: number
  agent_id: string | null
  prompt: string | null
  tool_input: string | null
  tool_output: string | null
  duration_ms: number | null
  tokens_in: number | null
  tokens_out: number | null
  tokens_json: string | null
  session_source: string | null
  tool_output_bytes: number | null
}

function rowToEvent(r: Row): TimelineEvent {
  const e: TimelineEvent = {
    ts: r.ts,
    sessionId: r.session_id,
    projectId: r.project_id,
    cwd: r.cwd,
    hookType: r.hook_type as HookType,
  }
  if (r.tool_name !== null) e.toolName = r.tool_name
  if (r.tool_use_id !== null) e.toolUseId = r.tool_use_id
  if (r.uuid !== null) e.uuid = r.uuid
  if (r.parent_uuid !== null) e.parentUuid = r.parent_uuid
  if (r.is_sidechain) e.isSidechain = true
  if (r.agent_id !== null) e.agentId = r.agent_id
  if (r.prompt !== null) e.prompt = r.prompt
  if (r.tool_input !== null) e.toolInput = r.tool_input
  if (r.tool_output !== null) e.toolOutput = r.tool_output
  if (r.duration_ms !== null) e.durationMs = r.duration_ms
  if (r.session_source !== null) e.sessionSource = r.session_source
  if (r.tool_output_bytes !== null && r.tool_output_bytes > 0) e.toolOutputBytes = r.tool_output_bytes
  if (r.tokens_json !== null) {
    try { e.tokens = JSON.parse(r.tokens_json) as TimelineEvent['tokens'] } catch {
      if (process.env.TOKENTRACKER_VERBOSE === '1') {
        process.stderr.write(`sessiontrace: malformed tokens_json for session=${r.session_id} ts=${r.ts}\n`)
      }
    }
  }
  return e
}

// Build a WHERE clause + params array for the shared filter shape. Each
// filter contributes both placeholders and corresponding parameter values.
function buildWhere(filter: EventFilter): { where: string; params: unknown[] } {
  const clauses: string[] = []
  const params: unknown[] = []
  if (filter.since) {
    clauses.push('ts >= ?')
    params.push(filter.since)
  }
  if (filter.until) {
    clauses.push('ts <= ?')
    params.push(filter.until)
  }
  if (filter.untilExclusive) {
    clauses.push('ts < ?')
    params.push(filter.untilExclusive)
  }
  if (filter.sessions && filter.sessions.length > 0) {
    const placeholders = filter.sessions.map(() => '?').join(',')
    clauses.push(`session_id IN (${placeholders})`)
    params.push(...filter.sessions)
  }
  if (filter.tools && filter.tools.length > 0) {
    const placeholders = filter.tools.map(() => '?').join(',')
    clauses.push(`tool_name IN (${placeholders})`)
    params.push(...filter.tools)
  }
  if (filter.errorsOnly) {
    // FIX-4 (Phase 01 review): tighten the heuristic. The previous match
    // `%Error%` produced false positives for benign strings like
    // "trace: NotFoundError handled" and "No Error reported". Claude Code's
    // documented tool_output error shape is a string that *starts* with
    // "Error:" — the tool_result block has `is_error: true` and the content
    // is rendered as `Error: <message>`. Anchor the match accordingly.
    //
    // Heuristic, not a guarantee: this is best-effort filtering for the
    // dashboard. If a tool deliberately writes a non-error string starting
    // with "Error:" (rare), it will still match — same with the old shape.
    clauses.push(`tool_output LIKE 'Error:%' ESCAPE '\\'`)
    // No bind needed; the pattern is a constant.
  }
  if (filter.search) {
    // Escape LIKE metacharacters (%, _, \) before building the pattern.
    // Parameterized queries prevent SQL injection but LIKE wildcards still
    // leak through bound parameters — they must be escaped explicitly.
    // The ESCAPE '\\' clause tells SQLite to treat '\' as the escape char.
    const escaped = filter.search.replace(/[\\%_]/g, '\\$&')
    const pattern = `%${escaped}%`
    clauses.push("(tool_input LIKE ? ESCAPE '\\' OR tool_output LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\')")
    params.push(pattern, pattern, pattern)
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  }
}

export function queryEvents(filter: EventFilter, db: DatabaseSyncInstance = getDb()): TimelineEvent[] {
  const { where, params } = buildWhere(filter)
  const limitClause = typeof filter.limit === 'number' && filter.limit >= 0 ? `LIMIT ${Math.floor(filter.limit)}` : ''
  const sql = `SELECT * FROM events ${where} ORDER BY ts ${filter.order === 'desc' ? 'DESC' : 'ASC'} ${limitClause}`
  const stmt = db.prepare(sql)
  const rows = stmt.all(...params) as Row[]
  return rows.map(rowToEvent)
}

export function aggregateByTool(
  filter: { since?: string; until?: string },
  db: DatabaseSyncInstance = getDb(),
): Array<{ toolName: string; count: number }> {
  const { where, params } = buildWhere(filter)
  const sql = `
    SELECT tool_name AS toolName, COUNT(*) AS count
    FROM events
    ${where ? where + ' AND tool_name IS NOT NULL' : 'WHERE tool_name IS NOT NULL'}
    GROUP BY tool_name
    ORDER BY count DESC
  `
  const stmt = db.prepare(sql)
  const rows = stmt.all(...params) as Array<{ toolName: string; count: number }>
  return rows
}

export type SessionRow = {
  sessionId: string
  projectId: string
  cwd: string
  firstTs: string
  lastTs: string
  eventCount: number
  lastHookType: string
}

export function sessionsForRange(
  filter: { since?: string; until?: string },
  db: DatabaseSyncInstance = getDb(),
): SessionRow[] {
  const { where, params } = buildWhere(filter)
  // Per-session aggregation: pick MIN/MAX timestamps + count + the
  // last_hook_type via a correlated subquery (simplest portable shape
  // for sqlite without window functions on every column).
  const sql = `
    SELECT
      session_id    AS sessionId,
      MIN(project_id) AS projectId,
      MIN(cwd)        AS cwd,
      MIN(ts)         AS firstTs,
      MAX(ts)         AS lastTs,
      COUNT(*)        AS eventCount
    FROM events
    ${where}
    GROUP BY session_id
    ORDER BY lastTs DESC
  `
  const stmt = db.prepare(sql)
  const rows = stmt.all(...params) as Array<Omit<SessionRow, 'lastHookType'>>
  // Second pass: fetch lastHookType per session in one query.
  const ids = rows.map((r) => r.sessionId)
  const lastHookMap = new Map<string, string>()
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',')
    const lastSql = `
      SELECT e.session_id AS sessionId, e.hook_type AS hookType
      FROM events e
      WHERE e.session_id IN (${placeholders})
        AND e.ts = (SELECT MAX(ts) FROM events e2 WHERE e2.session_id = e.session_id)
    `
    const lastStmt = db.prepare(lastSql)
    const lastRows = lastStmt.all(...ids) as Array<{ sessionId: string; hookType: string }>
    for (const r of lastRows) lastHookMap.set(r.sessionId, r.hookType)
  }
  return rows.map((r) => ({
    ...r,
    lastHookType: lastHookMap.get(r.sessionId) ?? '',
  }))
}

// Phase 02 — tag filter helpers.
// The `sessions` table (migration v2) holds the JSON-canonical snapshot
// for fast filter. JSON canonical at ~/.config/sessiontrace/sessions.json
// is still the source of truth; this helper is a perf path. Returns
// empty array if v2 hasn't been migrated yet (table missing → caught
// silently and treated as no tagged sessions).
export type TaggedSessionRow = {
  sessionId: string
  tags: string[]
  note?: string
}

export function sessionsForTags(
  filter: { tags?: string[] },
  db: DatabaseSyncInstance = getDb(),
): TaggedSessionRow[] {
  let rows: Array<{ session_id: string; tags: string | null; note: string | null }>
  try {
    const stmt = db.prepare('SELECT session_id, tags, note FROM sessions')
    rows = stmt.all() as Array<{ session_id: string; tags: string | null; note: string | null }>
  } catch {
    // v2 not migrated yet — caller treats this as "no tagged sessions".
    return []
  }
  const requestedTags = filter.tags ?? []
  const wantTagSet = new Set(requestedTags.map((t) => t.toLowerCase()))
  const result: TaggedSessionRow[] = []
  for (const r of rows) {
    let tagsArr: string[] = []
    if (r.tags) {
      try {
        const parsed = JSON.parse(r.tags) as unknown
        if (Array.isArray(parsed)) {
          tagsArr = parsed.filter((t): t is string => typeof t === 'string')
        }
      } catch {
        // Malformed tags JSON in this row: skip.
        continue
      }
    }
    // Tag filter: row matches if ANY requested tag is present in the row's tags.
    // (No filter → all tagged sessions.)
    if (wantTagSet.size > 0) {
      const hasMatch = tagsArr.some((t) => wantTagSet.has(t.toLowerCase()))
      if (!hasMatch) continue
    }
    const out: TaggedSessionRow = {
      sessionId: r.session_id,
      tags: tagsArr,
    }
    if (r.note !== null) out.note = r.note
    result.push(out)
  }
  return result
}
