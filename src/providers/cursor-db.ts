import type { SqliteDatabase } from '../sqlite.js'
import type { ParsedProviderCall } from './types.js'

// Everything that reads the Cursor state.vscdb for the Token Tracker. It runs inside a worker thread
// (cursor-worker.ts) so the synchronous node:sqlite calls never block `tokentracker serve`.
//
// The real database is ~17 GB with 568k bubble rows, so:
//   - no LIKE and no json_extract in a WHERE over the whole table: only primary-key RANGES
//     (`key >= 'bubbleId:' AND key < 'bubbleId;'`; ';' is the character after ':');
//   - rows are read in bounded pages (keyset on `key`), never `.all()` of the whole range;
//   - the time window is applied through the composer index first: only composers updated since the
//     floor have their bubble range read (the worklog Cursor source does the same).
//
// agentKv (decision, 2026-10-03): the old fallback summarised `agentKv:blob:*` rows into calls stamped
// `new Date()`. Measured on the real database, the decoded payloads are {role, content[], id,
// providerOptions} with NO request_id and NO message timestamp (content-addressed by hash), so no honest
// timestamp exists. Emitting them would show a fake burst of "today" usage, so agentKv emission is OFF.

export const DEFAULT_LOOKBACK_MS = 35 * 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
export const PAGE_ROWS = 250

export type KeyRange = { lo: string; hi: string }
/** `bubbleId:` .. `bubbleId;` is the key set LIKE 'bubbleId:%' matches, except that the range is case-sensitive (LIKE ignores ASCII case, so it would also match 'BUBBLEID:x'; Cursor writes the exact spelling). */
export const BUBBLE_RANGE: KeyRange = { lo: 'bubbleId:', hi: 'bubbleId;' }
export const composerBubbleRange = (composerId: string): KeyRange => ({
  lo: `bubbleId:${composerId}:`,
  hi: `bubbleId:${composerId};`,
})

/**
 * Lower time bound of a parse, floored to the UTC day: millisecond drift must never change the
 * cache key (a ms-precision floor made every run a cache miss). The floor is the older of
 * `lookbackStart` and now - 35 days, so short periods share one key and long periods reach older data.
 */
export function resolveTimeFloor(lookbackStart: string | undefined, nowMs: number): string {
  const defaultFloor = nowMs - DEFAULT_LOOKBACK_MS
  const requested = lookbackStart ? new Date(lookbackStart).getTime() : NaN
  const base = Number.isFinite(requested) ? Math.min(requested, defaultFloor) : defaultFloor
  return new Date(Math.floor(base / DAY_MS) * DAY_MS).toISOString()
}

export const isBusyError = (err: unknown): boolean =>
  /database is locked|SQLITE_BUSY|table is locked/i.test(err instanceof Error ? err.message : String(err))

/**
 * Still true when the table exists (schema recognised) even with zero bubbles; O(1) via the key index.
 * False only for a real mismatch (no such table, not a database). A locked database or any other failure
 * throws, so the caller can report it as what it is and never cache it as an empty success.
 */
export function validateSchema(db: SqliteDatabase): boolean {
  try {
    const rows = db.query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM cursorDiskKV WHERE key >= '${BUBBLE_RANGE.lo}' AND key < '${BUBBLE_RANGE.hi}' LIMIT 1)`,
    )
    return rows.length > 0
  } catch (err) {
    if (/no such table|not a database|malformed database schema/i.test(err instanceof Error ? err.message : String(err))) return false
    throw err
  }
}

export type BubbleScanRow = {
  key: string
  type: number | null
  input_tokens: number | null
  output_tokens: number | null
  model: string | null
  created_at: string | null
  conversation_id: string | null
  text: string | null
  code_blocks: string | null
}

type RawScanRow = BubbleScanRow & { valid: number }

// Every page is a bounded read: ORDER BY key LIMIT, no row filter in the WHERE (a filter that matches little
// would let one query scan a whole range, and a native sqlite call cannot be interrupted, so it would also
// delay shutdown). json_valid guards each json_extract, so one malformed value cannot fail the page; the
// heavy columns (text, code blocks) are only extracted for rows the caller will keep.
const WANTED = `json_extract(value, '$.createdAt') > ? AND (json_extract(value, '$.type') = 1 OR json_extract(value, '$.tokenCount.inputTokens') > 0)`
const guarded = (expr: string): string => `CASE WHEN json_valid(value) THEN ${expr} END`
const SCAN_SELECT = `
  SELECT key, json_valid(value) AS valid,
    ${guarded("json_extract(value, '$.type')")} AS type,
    ${guarded("json_extract(value, '$.tokenCount.inputTokens')")} AS input_tokens,
    ${guarded("json_extract(value, '$.tokenCount.outputTokens')")} AS output_tokens,
    ${guarded("json_extract(value, '$.modelInfo.modelName')")} AS model,
    ${guarded("json_extract(value, '$.createdAt')")} AS created_at,
    ${guarded("json_extract(value, '$.conversationId')")} AS conversation_id,
    CASE WHEN json_valid(value) AND ${WANTED} THEN substr(json_extract(value, '$.text'), 1, 500) END AS text,
    CASE WHEN json_valid(value) AND ${WANTED} THEN json_extract(value, '$.codeBlocks') END AS code_blocks
  FROM cursorDiskKV
`
const BATCH_SQL = `${SCAN_SELECT} WHERE key >= ? AND key <= ? ORDER BY key`
// Key page: the cheap part. Only the keys and the stored size of each value (length(CAST(value AS BLOB)) is a
// memory-speed read, an order of magnitude cheaper than any json_extract), so the rows can then be grouped into
// batches by bytes: a row with a million-element JSON array costs milliseconds to extract, 250 of them cost seconds,
// and a native sqlite call cannot be interrupted.
const KEY_PAGE_TAIL = ' ORDER BY key LIMIT ?'
const KEY_FIRST_SQL = `SELECT key, length(CAST(value AS BLOB)) AS len FROM cursorDiskKV WHERE key >= ? AND key < ? ${KEY_PAGE_TAIL}`
const KEY_NEXT_SQL = `SELECT key, length(CAST(value AS BLOB)) AS len FROM cursorDiskKV WHERE key > ? AND key < ? ${KEY_PAGE_TAIL}`

/** One extraction batch stops at about this many bytes of values (a single larger row is read alone). */
export const PAGE_BYTE_BUDGET = 8 * 1024 * 1024
/** A row larger than this is not read at all: it is skipped and counted. */
export const ROW_BYTE_CAP = 64 * 1024 * 1024

export type Pace = () => Promise<void>

export interface ScanLimits {
  pageRows?: number
  byteBudget?: number
  rowCap?: number
}

/**
 * Reads the rows of one key range that are user messages or have tokens, newer than `floorIso`: key pages of at most
 * PAGE_ROWS rows, each split into extraction batches of at most `byteBudget` bytes. Returns how many rows were
 * skipped (value not valid JSON, or larger than `rowCap`).
 */
export async function scanBubbleRange(
  db: SqliteDatabase,
  range: KeyRange,
  floorIso: string,
  onRow: (row: BubbleScanRow) => void,
  pace?: Pace,
  limits: ScanLimits = {},
): Promise<number> {
  const pageRows = limits.pageRows ?? PAGE_ROWS
  const byteBudget = limits.byteBudget ?? PAGE_BYTE_BUDGET
  const rowCap = limits.rowCap ?? ROW_BYTE_CAP
  let skipped = 0

  const extract = async (first: string, last: string): Promise<void> => {
    // parameters in textual order: the two floor placeholders of the select list, then the key bounds
    for (const row of db.query<RawScanRow>(BATCH_SQL, [floorIso, floorIso, first, last])) {
      if (!row.valid) { skipped++; continue }
      if (typeof row.created_at !== 'string' || row.created_at <= floorIso) continue
      if (row.type === 1 || (row.input_tokens ?? 0) > 0) onRow(row)
    }
    if (pace) await pace()
  }

  let sql = KEY_FIRST_SQL
  let lo = range.lo
  for (;;) {
    const page = db.query<{ key: string; len: number | null }>(sql, [lo, range.hi, pageRows])
    let batch: { first: string; last: string; bytes: number } | null = null
    for (const k of page) {
      const len = k.len ?? 0
      if (len > rowCap) {
        // never inside a batch: the batch ends before it (its range must not cover this key)
        if (batch) { await extract(batch.first, batch.last); batch = null }
        skipped++
        continue
      }
      if (batch && batch.bytes + len > byteBudget) { await extract(batch.first, batch.last); batch = null }
      batch = batch ? { first: batch.first, last: k.key, bytes: batch.bytes + len } : { first: k.key, last: k.key, bytes: len }
    }
    if (batch) await extract(batch.first, batch.last)
    if (page.length < pageRows) return skipped
    lo = page[page.length - 1].key
    sql = KEY_NEXT_SQL
  }
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n) || n <= 0) return null
  return n < 1e12 ? n * 1000 : n
}

/**
 * Composers updated since `floorMs` (from the composerHeaders table), or null when there is no usable
 * index (table missing or empty): the caller then scans the whole bubble range. Headers with an
 * unreadable timestamp are kept (never drop data on a parse doubt).
 * Known limit (kept on purpose, pinned by a spec): a composer whose header is older than the floor is not
 * read even if it holds a newer bubble, and composers without a header are not read.
 */
export function recentComposerIds(db: SqliteDatabase, floorMs: number): string[] | null {
  try {
    const rows = db.query<{ composerId: string | null; createdAt: unknown; lastUpdatedAt: unknown }>(
      'SELECT composerId, createdAt, lastUpdatedAt FROM composerHeaders WHERE composerId IS NOT NULL AND composerId != ?',
      [''],
    )
    if (rows.length === 0) return null
    const ids: string[] = []
    for (const r of rows) {
      const ts = num(r.lastUpdatedAt) ?? num(r.createdAt)
      if (ts === null || ts >= floorMs) ids.push(String(r.composerId))
    }
    return ids
  } catch (err) {
    if (isBusyError(err)) throw err // a locked database is not "no index": do not fall back to a whole-range scan
    return null
  }
}

type CodeBlock = { languageId?: string }

function extractLanguages(codeBlocksJson: string | null): string[] {
  if (!codeBlocksJson) return []
  try {
    const blocks = JSON.parse(codeBlocksJson) as CodeBlock[]
    if (!Array.isArray(blocks)) return []
    const langs = new Set<string>()
    for (const block of blocks) {
      if (block.languageId && block.languageId !== 'plaintext') langs.add(block.languageId)
    }
    return [...langs]
  } catch {
    return []
  }
}

/** A token count from a JSON value of any type: a finite non-negative number, 0 for a missing one, null when unusable. */
function tokenCount(v: unknown): number | null {
  if (v === null || v === undefined) return 0
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}

const byCreatedAt = <T extends { created_at: string | null }>(a: T, b: T): number => {
  const x = a.created_at ?? ''
  const y = b.created_at ?? ''
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * The conversation a bubble belongs to. Current Cursor builds leave the JSON `conversationId` empty; the composer id
 * is always the middle of the row key, `bubbleId:<composerId>:<bubbleId>`. A composer segment with a line break is a
 * tool-call sub-row (`bubbleId:task-call_x\nfc_y:<bubble>`), not a conversation of its own.
 */
export function conversationIdOf(row: Pick<BubbleScanRow, 'key' | 'conversation_id'>): string | null {
  const fromJson = row.conversation_id
  if (fromJson !== null && fromJson !== undefined && fromJson !== '') return String(fromJson)
  const key = typeof row.key === 'string' ? row.key : ''
  if (!key.startsWith('bubbleId:')) return null
  const end = key.indexOf(':', 'bubbleId:'.length)
  if (end < 0) return null
  const composerId = key.slice('bubbleId:'.length, end)
  if (!composerId || /[\r\n\0]/.test(composerId)) return null
  return composerId
}

/**
 * Bubble rows -> provider calls. `costUSD` is 0 here: pricing lives in main-thread module state
 * (loadPricing, aliases), so the main thread prices the calls after the worker returns them.
 */
export async function parseBubbles(
  db: SqliteDatabase,
  seenKeys: Set<string>,
  timeFloorIso: string,
  pace?: Pace,
  stats?: { skippedRows: number },
): Promise<ParsedProviderCall[]> {
  const ids = recentComposerIds(db, new Date(timeFloorIso).getTime())
  const ranges = ids ? ids.map(composerBubbleRange) : [BUBBLE_RANGE]

  const users: BubbleScanRow[] = []
  const bubbles: BubbleScanRow[] = []
  for (const range of ranges) {
    const skipped = await scanBubbleRange(db, range, timeFloorIso, (row) => {
      if (row.type === 1) users.push(row)
      if ((row.input_tokens ?? 0) > 0) bubbles.push(row)
    }, pace)
    if (stats) stats.skippedRows += skipped
    if (pace && ids) await pace()
  }
  users.sort(byCreatedAt)
  bubbles.sort(byCreatedAt)

  const userMessages = new Map<string, string[]>()
  for (const u of users) {
    const id = conversationIdOf(u)
    if (id === null || !u.text) continue
    const list = userMessages.get(id) ?? []
    list.push(String(u.text))
    userMessages.set(id, list)
  }

  const results: ParsedProviderCall[] = []
  let skipped = 0
  for (const row of bubbles) {
    try {
      // The JSON may hold any type (a numeric conversationId, "inputTokens":"100"): coerce here so every call has
      // exactly the shape the cache validator requires, or drop the row and count it. Zero tokens is not a call.
      const inputTokens = tokenCount(row.input_tokens)
      const outputTokens = tokenCount(row.output_tokens)
      if (inputTokens === null || outputTokens === null) { skipped++; continue }
      if (inputTokens === 0 && outputTokens === 0) continue

      const createdAt = row.created_at ?? ''
      const conversationId = conversationIdOf(row) ?? 'unknown'
      const dedupKey = `cursor:${conversationId}:${createdAt}:${inputTokens}:${outputTokens}`
      if (seenKeys.has(dedupKey)) continue
      seenKeys.add(dedupKey)

      const convMessages = userMessages.get(conversationId) ?? []
      const userQuestion = convMessages.length > 0 ? convMessages.shift()! : ''
      const userText = (userQuestion + ' ' + (row.text === null || row.text === undefined ? '' : String(row.text))).trim()

      const languages = extractLanguages(row.code_blocks)
      const cursorTools: string[] = languages.length > 0 ? ['cursor:edit', ...languages.map((l) => `lang:${l}`)] : []
      const model = row.model === null || row.model === undefined || row.model === '' ? 'default' : String(row.model)

      results.push({
        provider: 'cursor',
        model,
        inputTokens,
        outputTokens,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        webSearchRequests: 0,
        costUSD: 0,
        tools: cursorTools,
        bashCommands: [],
        timestamp: createdAt,
        speed: 'standard',
        deduplicationKey: dedupKey,
        userMessage: userText,
        sessionId: conversationId,
      })
    } catch {
      skipped++
    }
  }
  if (stats) stats.skippedRows += skipped
  if (skipped > 0) process.stderr.write(`tokentracker: skipped ${skipped} unreadable Cursor entries\n`)
  return results
}
