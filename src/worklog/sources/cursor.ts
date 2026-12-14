import { existsSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { getSqliteLoadError, isSqliteAvailable, openDatabase, type SqliteDatabase } from '../../sqlite.js'
import type { ProjectRef, TitleKind } from '../types.js'
import { minuteFloor } from '../time.js'

// Passive Cursor source (SPEC-0028 FR-002, Decision 10). Reads only:
//   composerHeaders columns + json_extract(value, '$.name' / workspace fsPath / parentComposerId)
//   bubble json_extract(value, '$.createdAt') through a primary-key range per composer
//   ai_code_hashes.timestamp, fileName (a path, never content) and conversation_summaries.title.
// Never selects bubble text, richText, code blocks, diffs or tracked_file_content,
// and never uses LIKE or json_extract in a WHERE/ORDER BY over cursorDiskKV
// (the real state.vscdb is ~17 GB; only indexed and PK-range queries are safe).

export const NO_WORKSPACE_KEY = 'cursor:no-workspace'
export const NO_WORKSPACE_REF: ProjectRef = { key: NO_WORKSPACE_KEY, name: 'cursor (no workspace)', path: '' }
export const UNTITLED = 'Untitled Cursor chat'
const BUSY_RETRY_MS = 200
/** readTracking yields to the event loop (pace) every this many rows. */
export const TRACKING_PACE_ROWS = 500

export interface CursorHeader {
  composerId: string
  createdAt: number
  lastUpdatedAt: number
  isSubagent: boolean
  name: string
  fsPath: string
  parentId: string
}

/** What the persisted index keeps per composer (no private text). */
export interface CursorEntry {
  lastUpdatedAt: number
  points: number[]
  title: string
  titleKind: TitleKind
  /** Effective project path: workspace fsPath, else dirname of the first edited file, else ''. */
  fsPath: string
  subagent: boolean
  parentId: string
  /** Set when the tracking DB could not be read for this entry (points/title/path may be incomplete): it is re-read on a later pass. */
  trackingMissing?: boolean
  /** Set when the tracking DB file did not exist at read time: a stable state (no retry loop); re-read once the file appears. */
  trackingAbsent?: boolean
}

type Fail = { ok: false; reason: string }
type Result<T> = { ok: true; value: T } | Fail

const isBusy = (err: unknown): boolean => /database is locked|SQLITE_BUSY/i.test((err as Error)?.message ?? '')
const isSqliteFailure = (err: unknown): boolean => /^ERR_SQLITE/.test((err as { code?: string })?.code ?? '')
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const yieldTurn = () => new Promise<void>((r) => setImmediate(r))

export interface PacerOptions { sliceMs?: number; sleepMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }

/**
 * node:sqlite queries are synchronous, so a long read loop blocks every other request
 * (a single `await setImmediate` per composer is not enough: each await hop of another
 * request then waits behind one more query). The returned function lets the loop run
 * for `sliceMs`, then sleeps `sleepMs` so other work gets a real idle window.
 */
export function createPacer(opts: PacerOptions = {}): () => Promise<void> {
  const { sliceMs = 20, sleepMs = 15, now = Date.now, sleep: nap = sleep } = opts
  let sliceStart = now()
  return async () => {
    if (now() - sliceStart < sliceMs) {
      await yieldTurn()
      return
    }
    await nap(sleepMs)
    sliceStart = now()
  }
}

/** Epoch ms from an ISO string, numeric string, seconds (< 1e12) or ms number; null when missing or invalid. */
export function normalizeMs(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? (raw < 1e12 ? raw * 1000 : raw) : null
  if (typeof raw !== 'string') return null
  const t = raw.trim()
  if (!t) return null
  if (/^\d+(\.\d+)?$/.test(t)) return normalizeMs(Number(t))
  const parsed = Date.parse(t)
  return Number.isNaN(parsed) ? null : parsed
}

/** Why a Cursor DB cannot be opened at all (no SQLite, file missing), or null. Cheap: no DB access. */
export function cursorDbProblem(path: string, label = 'Cursor database'): string | null {
  if (!isSqliteAvailable()) return getSqliteLoadError()
  return existsSync(path) ? null : `${label} not found: ${path}`
}

export const TRACKING_ABSENT_NOTE = 'Cursor tracking data not present'

/** True when SQLite works but the tracking DB file does not exist (Cursor never wrote one): no DB access. */
export function trackingFileAbsent(path: string): boolean {
  return isSqliteAvailable() && !existsSync(path)
}

/** Opens `path` read-only for `fn`, always closing it. SQLITE_BUSY retries once after 200 ms. */
export async function withCursorDb<T>(path: string, label: string, fn: (db: SqliteDatabase) => Promise<T>): Promise<Result<T>> {
  const problem = cursorDbProblem(path, label)
  if (problem) return { ok: false, reason: problem }
  for (let attempt = 0; ; attempt++) {
    let db: SqliteDatabase | undefined
    try {
      db = openDatabase(path)
      return { ok: true, value: await fn(db) }
    } catch (err) {
      if (isBusy(err)) {
        if (attempt === 0) {
          await sleep(BUSY_RETRY_MS)
          continue
        }
        return { ok: false, reason: `${label} is busy (locked by Cursor); it will be retried` }
      }
      if (isSqliteFailure(err)) {
        console.error(`[worklog] ${label} cannot be read (${(err as { code?: string }).code})`)
        return { ok: false, reason: `${label} cannot be read` }
      }
      throw err
    } finally {
      db?.close()
    }
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export interface HeaderList { found: boolean; reason?: string; headers: CursorHeader[]; notes: string[] }

function headersFromTable(db: SqliteDatabase, sinceMs: number): CursorHeader[] {
  const rows = db.query(
    `SELECT composerId, createdAt, COALESCE(lastUpdatedAt, createdAt) AS lastUpdatedAt, isSubagent,
            json_extract(value,'$.name') AS name,
            json_extract(value,'$.workspaceIdentifier.uri.fsPath') AS fsPath,
            json_extract(value,'$.subagentInfo.parentComposerId') AS parentId
       FROM composerHeaders WHERE composerId IS NOT NULL AND composerId != '' AND COALESCE(lastUpdatedAt, createdAt) >= ?`,
    [sinceMs],
  )
  return rows.map((x): CursorHeader => ({
    composerId: str(x['composerId']), createdAt: normalizeMs(x['createdAt']) ?? 0, lastUpdatedAt: normalizeMs(x['lastUpdatedAt']) ?? 0,
    isSubagent: Number(x['isSubagent']) === 1, name: str(x['name']).trim(), fsPath: str(x['fsPath']), parentId: str(x['parentId']),
  }))
}

function headersFromComposerData(db: SqliteDatabase, sinceMs: number): CursorHeader[] {
  const rows = db.query(
    `SELECT key, json_extract(value,'$.name') AS n, json_extract(value,'$.createdAt') AS ca,
            json_extract(value,'$.lastUpdatedAt') AS lu, json_extract(value,'$.workspaceIdentifier.uri.fsPath') AS fp
       FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'`,
  )
  const headers: CursorHeader[] = []
  for (const x of rows) {
    const createdAt = normalizeMs(x['ca']) ?? 0
    const lastUpdatedAt = normalizeMs(x['lu']) ?? createdAt
    const composerId = str(x['key']).slice('composerData:'.length)
    if (!composerId || lastUpdatedAt < sinceMs) continue
    headers.push({ composerId, createdAt, lastUpdatedAt, isSubagent: false, name: str(x['n']).trim(), fsPath: str(x['fp']), parentId: '' })
  }
  return headers
}

export async function listComposerHeaders(stateDb: string, sinceMs: number): Promise<HeaderList> {
  const r = await withCursorDb(stateDb, 'Cursor database', async (db) => {
    let note = 'composerHeaders missing; using composerData'
    if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='composerHeaders'").length > 0) {
      try {
        return { headers: headersFromTable(db, sinceMs), notes: [] as string[] }
      } catch (err) {
        // A schema change (missing column) must not blank the whole source; a lock or a bug still propagates.
        if (isBusy(err) || !isSqliteFailure(err)) throw err
        const code = (err as { code?: string }).code
        console.error(`[worklog] composerHeaders cannot be queried (${code}); using composerData`)
        note = `composerHeaders could not be queried (${code}); using composerData`
      }
    }
    return { headers: headersFromComposerData(db, sinceMs), notes: [note] }
  })
  if (!r.ok) return { found: false, reason: r.reason, headers: [], notes: [] }
  return { found: true, ...r.value }
}

const ID_CHUNK = 200

/**
 * Headers of exactly these composers, whatever their age (a subagent chain's parent can be older than the window).
 * One bounded query per chunk; ids that no longer exist are simply absent from the result.
 */
export async function listHeadersByIds(stateDb: string, ids: string[]): Promise<HeaderList> {
  const r = await withCursorDb(stateDb, 'Cursor database', async (db) => {
    const headers: CursorHeader[] = []
    const hasTable = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='composerHeaders'").length > 0
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const chunk = ids.slice(i, i + ID_CHUNK)
      const marks = chunk.map(() => '?').join(',')
      if (hasTable) {
        const rows = db.query(
          `SELECT composerId, createdAt, COALESCE(lastUpdatedAt, createdAt) AS lastUpdatedAt, isSubagent,
                  json_extract(value,'$.name') AS name,
                  json_extract(value,'$.workspaceIdentifier.uri.fsPath') AS fsPath,
                  json_extract(value,'$.subagentInfo.parentComposerId') AS parentId
             FROM composerHeaders WHERE composerId IN (${marks})`,
          chunk,
        )
        for (const x of rows) {
          headers.push({
            composerId: str(x['composerId']), createdAt: normalizeMs(x['createdAt']) ?? 0, lastUpdatedAt: normalizeMs(x['lastUpdatedAt']) ?? 0,
            isSubagent: Number(x['isSubagent']) === 1, name: str(x['name']).trim(), fsPath: str(x['fsPath']), parentId: str(x['parentId']),
          })
        }
      } else {
        const rows = db.query(
          `SELECT key, json_extract(value,'$.name') AS n, json_extract(value,'$.createdAt') AS ca,
                  json_extract(value,'$.lastUpdatedAt') AS lu, json_extract(value,'$.workspaceIdentifier.uri.fsPath') AS fp
             FROM cursorDiskKV WHERE key IN (${marks})`,
          chunk.map((id) => `composerData:${id}`),
        )
        for (const x of rows) {
          const createdAt = normalizeMs(x['ca']) ?? 0
          headers.push({
            composerId: str(x['key']).slice('composerData:'.length), createdAt, lastUpdatedAt: normalizeMs(x['lu']) ?? createdAt,
            isSubagent: false, name: str(x['n']).trim(), fsPath: str(x['fp']), parentId: '',
          })
        }
      }
    }
    return { headers, notes: [] as string[] }
  })
  if (!r.ok) return { found: false, reason: r.reason, headers: [], notes: [] }
  return { found: true, ...r.value }
}

interface TrackingRows { points: Map<string, Set<number>>; firstFile: Map<string, string>; titles: Map<string, string> }
interface TrackingRead {
  rows: TrackingRows
  notes: string[]
  /** The tracking DB could not be read at all (busy, broken). */
  missing: boolean
  /** The tracking DB file does not exist: stable, not a failure. */
  absent: boolean
}

async function readTracking(trackingDb: string, ids: Set<string>, sinceCreated: number, pace: () => Promise<void>): Promise<TrackingRead> {
  const rows: TrackingRows = { points: new Map(), firstFile: new Map(), titles: new Map() }
  const notes: string[] = []
  if (ids.size === 0) return { rows, notes, missing: false, absent: false }
  if (trackingFileAbsent(trackingDb)) return { rows, notes: [TRACKING_ABSENT_NOTE], missing: false, absent: true }
  const r = await withCursorDb(trackingDb, 'Cursor tracking database', async (db) => {
    // createdAt is indexed; one bounded pass beats one unindexed conversationId scan per composer.
    const hashes = db.query(
      'SELECT conversationId, timestamp, fileName FROM ai_code_hashes WHERE createdAt >= ? AND conversationId IS NOT NULL ORDER BY createdAt',
      [sinceCreated],
    )
    if (hashes.length === 0 && db.query('SELECT 1 AS x FROM ai_code_hashes LIMIT 1').length > 0) {
      notes.push('Cursor tracking data has no rows in this period (its timestamps may use another unit)')
    }
    let seen = 0
    for (const h of hashes) {
      if (++seen % TRACKING_PACE_ROWS === 0) await pace()
      const id = str(h['conversationId'])
      if (!ids.has(id)) continue
      const ts = normalizeMs(h['timestamp'])
      if (ts !== null) {
        const set = rows.points.get(id) ?? new Set<number>()
        set.add(minuteFloor(ts))
        rows.points.set(id, set)
      }
      const file = str(h['fileName'])
      if (file && isAbsolute(file) && !rows.firstFile.has(id)) rows.firstFile.set(id, file)
    }
    for (const s of db.query("SELECT conversationId, title FROM conversation_summaries WHERE title IS NOT NULL AND title != ''")) {
      const id = str(s['conversationId'])
      if (ids.has(id)) rows.titles.set(id, str(s['title']).trim())
    }
  })
  if (r.ok) return { rows, notes, missing: false, absent: false }
  return { rows, notes: [`Cursor tracking data unavailable: ${r.reason}`], missing: true, absent: false }
}

export interface ReadEntriesOptions {
  stateDb: string
  trackingDb: string
  headers: CursorHeader[]
  /** Called after each composer is read (the service persists progress from here). */
  onEntry?: (id: string, entry: CursorEntry) => void
  /** Checked between composers; return true to stop early (inline time budget). */
  shouldStop?: () => boolean
  /** Awaited after each composer (default: a fresh createPacer()). */
  pace?: () => Promise<void>
}

export interface EntriesResult {
  found: boolean
  reason?: string
  entries: Map<string, CursorEntry>
  notes: string[]
  /** True when the tracking DB could not be read: the entries are flagged `trackingMissing` and should be re-read later. */
  trackingMissing: boolean
  /** True when the tracking DB file does not exist: entries are flagged `trackingAbsent` (no retry backoff). */
  trackingAbsent: boolean
}

/** Reads bubbles (PK range per composer) and tracking rows for exactly the given headers. */
export async function readCursorEntries(opts: ReadEntriesOptions): Promise<EntriesResult> {
  const entries = new Map<string, CursorEntry>()
  if (opts.headers.length === 0) return { found: true, entries, notes: [], trackingMissing: false, trackingAbsent: false }
  const ids = new Set(opts.headers.map((h) => h.composerId))
  const created = opts.headers.map((h) => h.createdAt).filter((c) => c > 0)
  const minCreated = created.length > 0 ? Math.min(...created) : 0
  const pace = opts.pace ?? createPacer()
  const tracking = await readTracking(opts.trackingDb, ids, minCreated, pace)
  const r = await withCursorDb(opts.stateDb, 'Cursor database', async (db) => {
    for (const h of opts.headers) {
      if (opts.shouldStop?.()) break
      const pts = new Set<number>()
      for (const row of db.query(
        "SELECT json_extract(value,'$.createdAt') AS c FROM cursorDiskKV WHERE key >= ? AND key < ?",
        [`bubbleId:${h.composerId}:`, `bubbleId:${h.composerId};`],
      )) {
        const ms = normalizeMs(row['c'])
        if (ms !== null) pts.add(minuteFloor(ms))
      }
      for (const p of tracking.rows.points.get(h.composerId) ?? []) pts.add(p)
      if (pts.size === 0) {
        for (const ms of [h.createdAt, h.lastUpdatedAt]) if (ms > 0) pts.add(minuteFloor(ms))
      }
      const summary = tracking.rows.titles.get(h.composerId)
      const file = tracking.rows.firstFile.get(h.composerId)
      const entry: CursorEntry = {
        lastUpdatedAt: h.lastUpdatedAt,
        points: [...pts].sort((a, b) => a - b),
        title: h.name || summary || UNTITLED,
        titleKind: h.name ? 'composer-name' : summary ? 'summary' : 'fallback',
        fsPath: h.fsPath || (file ? dirname(file) : ''),
        subagent: h.isSubagent,
        parentId: h.parentId,
        ...(tracking.missing ? { trackingMissing: true } : {}),
        ...(tracking.absent ? { trackingAbsent: true } : {}),
      }
      entries.set(h.composerId, entry)
      opts.onEntry?.(h.composerId, entry)
      await pace()
    }
  })
  if (!r.ok) return { found: false, reason: r.reason, entries, notes: [], trackingMissing: false, trackingAbsent: false }
  return { found: true, entries, notes: tracking.notes, trackingMissing: tracking.missing, trackingAbsent: tracking.absent }
}
