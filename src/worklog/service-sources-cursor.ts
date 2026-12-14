import type { WorklogDeps } from './deps.js'
import type { ProjectRef, SourceSession } from './types.js'
import type { IndexData } from './index-cache.js'
import {
  cursorDbProblem, listComposerHeaders, listHeadersByIds, readCursorEntries, trackingFileAbsent, TRACKING_ABSENT_NOTE, type CursorHeader,
} from './sources/cursor.js'
import { toCursorSessions } from './sources/cursor-sessions.js'
import { readCursorTranscripts, type DecodeMemo } from './sources/cursor-transcripts.js'
import type { Diagnostics } from './types.js'

// Cursor half of the source collector (split out of service-sources.ts, Decision 1
// split rule). It owns everything that has to stay consistent between the inline
// request path, the background warm-up and the status stamp: the stale-entry test,
// the failure state, the pending count and the tracking retry backoff.

type SourceDiag = Diagnostics['sources']['cursor']

export interface CursorHost {
  deps: WorklogDeps
  /** The persisted index (loaded lazily by the owner). */
  index: () => IndexData
  markDirty: () => void
  isExcluded: (path: string) => boolean
  inlineBudgetMs: number
}

export interface CursorCollect { diag: SourceDiag; sessions: SourceSession[]; excluded: number; excludedKeys: string[] }
export interface StaleList { found: boolean; all: CursorHeader[]; stale: CursorHeader[]; notes: string[] }

/** A tracking DB that stays unreadable is retried this often, doubling per failure up to the cap. */
export const TRACKING_RETRY_BASE_MS = 30_000
export const TRACKING_RETRY_MAX_MS = 600_000
/** One quiet retry pass re-reads at most this many composers (a big backlog drains over several passes). */
export const TRACKING_RETRY_PASS_CAP = 200
/** A backed-off tracking DB must read cleanly this many passes in a row before the backoff resets (flapping must not reset it). */
export const TRACKING_CLEAN_PASSES_TO_RESET = 3
/** Ancestor levels fetched by id for one request (a chain deeper than this stays partly unresolved). */
const CHAIN_LOOKUP_DEPTH = 8
const UNAVAILABLE = 'Cursor tracking data unavailable'
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Short, path-free token for a failure reason (it goes into the status stamp). */
function token(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
  return h.toString(36)
}

export function createCursorSource(host: CursorHost) {
  const { deps } = host
  const memo: DecodeMemo = new Map()
  const titleMemo = new Map<string, string | null>()
  let failure: { reason: string; absent: boolean } | null = null
  /**
   * Composers known to be stale, whatever window found them: the one indexing state that indexingNow() and the status stamp
   * report. A full listing (warm-up, sinceMs 0) replaces it; a windowed listing only adds to it, so switching day windows
   * cannot change it. A set (not a counter) so a warm-up read and an inline read of the same chat count once.
   */
  const pendingIds = new Set<string>()
  let trackingRetryAt = 0
  let trackingFailures = 0
  let cleanPasses = 0
  let trackingEscalatedAt = 0
  let trackingNote: string | null = null
  let readNotes: string[] = []

  const setFailure = (reason: string | undefined): string => {
    const text = reason ?? 'Cursor database cannot be read'
    failure = { reason: text, absent: cursorDbProblem(deps.cursorStateDb) !== null }
    return text
  }

  /**
   * Never indexed, updated since, read without its tracking data and the retry backoff has elapsed, or read
   * while the tracking file was absent and it exists now. The file check runs once per returned predicate.
   */
  const stalePredicate = (): ((h: CursorHeader) => boolean) => {
    const trackingNow = !trackingFileAbsent(deps.cursorTrackingDb)
    return (h) => {
      const e = host.index().cursor[h.composerId]
      return !e || e.lastUpdatedAt !== h.lastUpdatedAt
        || (e.trackingMissing === true && deps.now() >= trackingRetryAt)
        || (e.trackingAbsent === true && trackingNow)
    }
  }

  async function listStale(sinceMs: number): Promise<StaleList> {
    const list = await listComposerHeaders(deps.cursorStateDb, sinceMs)
    if (!list.found) {
      setFailure(list.reason)
      pendingIds.clear() // unknown while the state DB cannot be read: the failure is reported, a stale count would be a lie
      return { found: false, all: [], stale: [], notes: [] }
    }
    failure = null
    const stale = list.headers.filter(stalePredicate()).sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt)
    if (sinceMs <= 0) pendingIds.clear()
    for (const h of stale) pendingIds.add(h.composerId)
    return { found: true, all: list.headers, stale, notes: list.notes }
  }

  /** Reads the given composers into the index. false = the state DB could not be read (failure recorded). */
  async function readStale(stale: CursorHeader[], o: { shouldStop?: () => boolean; onEntry?: () => void } = {}): Promise<boolean> {
    const idx = host.index()
    let read = 0
    const res = await readCursorEntries({
      stateDb: deps.cursorStateDb, trackingDb: deps.cursorTrackingDb, headers: stale, shouldStop: o.shouldStop,
      onEntry: (id, entry) => {
        idx.cursor[id] = entry
        host.markDirty()
        read++
        pendingIds.delete(id)
        o.onEntry?.()
      },
    })
    if (!res.found) {
      setFailure(res.reason)
      return false
    }
    failure = null
    if (read > 0) {
      if (res.trackingMissing) {
        // The inline request and the warm-up can fail on the same lock at the same moment: that counts once.
        const t = deps.now()
        if (trackingFailures === 0 || t - trackingEscalatedAt >= TRACKING_RETRY_BASE_MS) {
          trackingFailures++
          trackingEscalatedAt = t
        }
        cleanPasses = 0
        trackingRetryAt = Math.max(trackingRetryAt, t + Math.min(TRACKING_RETRY_BASE_MS * 2 ** (trackingFailures - 1), TRACKING_RETRY_MAX_MS))
      } else if (!res.trackingAbsent) {
        // One clean batch does not prove the DB is healthy again: the backoff resets after a clean streak or once nothing is left to retry.
        cleanPasses++
        if (cleanPasses >= TRACKING_CLEAN_PASSES_TO_RESET || !Object.values(idx.cursor).some((e) => e.trackingMissing === true)) {
          cleanPasses = 0
          trackingFailures = 0
          trackingRetryAt = 0
        }
      }
      trackingNote = res.notes.find((n) => n.startsWith(UNAVAILABLE)) ?? null
      readNotes = res.notes.filter((n) => !n.startsWith(UNAVAILABLE) && n !== TRACKING_ABSENT_NOTE)
    }
    return true
  }

  function prune(all: CursorHeader[]): void {
    const live = new Set(all.map((h) => h.composerId))
    const idx = host.index()
    for (const id of Object.keys(idx.cursor)) if (!live.has(id)) delete idx.cursor[id]
  }

  /**
   * A subagent's workspace and root come from its ancestors. An ancestor older than the window that the warm-up
   * has not indexed yet (first run, or changed since) would leave the chain broken and the minutes unattributed,
   * so such parents are fetched by id (bounded by CHAIN_LOOKUP_DEPTH levels) and read into the index.
   * `shouldStop` is the request's inline budget: true means a lookup was skipped (the next request continues).
   */
  async function resolveChainParents(inWindow: CursorHeader[], shouldStop: () => boolean): Promise<{ stopped: boolean }> {
    const idx = host.index()
    const asked = new Set<string>()
    for (let depth = 0; depth < CHAIN_LOOKUP_DEPTH; depth++) {
      const missing = new Set<string>()
      for (const h of inWindow) {
        const seen = new Set<string>([h.composerId])
        let e = idx.cursor[h.composerId]
        while (e?.subagent && e.parentId && !seen.has(e.parentId)) {
          seen.add(e.parentId)
          const parent = idx.cursor[e.parentId]
          if (!parent) {
            if (!asked.has(e.parentId)) missing.add(e.parentId)
            break
          }
          e = parent
        }
      }
      if (missing.size === 0) return { stopped: false }
      if (shouldStop()) return { stopped: true }
      for (const id of missing) asked.add(id)
      const found = await listHeadersByIds(deps.cursorStateDb, [...missing])
      if (!found.found || found.headers.length === 0) return { stopped: false }
      if (!(await readStale(found.headers, { shouldStop }))) return { stopped: false }
      // The budget can end in the middle of the batch: parents it left unread are still missing.
      if (shouldStop() && found.headers.some((h) => !idx.cursor[h.composerId])) return { stopped: true }
    }
    return { stopped: false }
  }

  /**
   * `budgetDeadline` (epoch ms) is the request's shared inline-read deadline; without it this source spends its own budget.
   * `deferred` = chats of this window the budget left unread (the background pass reads them).
   */
  async function collect(window: { start: number; end: number }, resolve: (p: string) => ProjectRef, budgetDeadline?: number): Promise<CursorCollect & { pending: number; deferred: number }> {
    const none = (diag: SourceDiag) => ({ diag, sessions: [] as SourceSession[], excluded: 0, excludedKeys: [] as string[], pending: 0, deferred: 0 })
    const list = await listStale(window.start)
    if (!list.found) return none({ found: false, reason: failure?.reason })
    const notes = [...list.notes]
    const deadline = budgetDeadline ?? Date.now() + host.inlineBudgetMs
    const shouldStop = (): boolean => Date.now() >= deadline
    if (list.stale.length > 0) {
      if (!(await readStale(list.stale, { shouldStop }))) return none({ found: false, reason: failure?.reason })
    }
    failure = null
    let deferred = list.stale.filter((h) => pendingIds.has(h.composerId)).length
    const chain = await resolveChainParents(list.all, shouldStop)
    if (chain.stopped) deferred++
    const idx = host.index()
    // Chats of THIS window still waiting for a read (a note for this day only; the global state is pendingIds).
    const pending = list.all.filter(stalePredicate()).length
    const entries = new Map(list.all.flatMap((h) => (idx.cursor[h.composerId] ? [[h.composerId, idx.cursor[h.composerId]!] as const] : [])))
    const known = new Set([...list.all.map((h) => h.composerId), ...Object.keys(idx.cursor)])
    const fromDb = toCursorSessions(entries, resolve, host.isExcluded, window, idx.cursor)
    const orphans = await readCursorTranscripts({
      baseDir: deps.cursorBaseDir, sinceMs: window.start, knownIds: known, resolve, isExcluded: host.isExcluded, probe: deps.probe, window, memo, titleMemo, shouldStop,
    })
    // The budget cut the transcript scan short: the response is partial, the next request continues (titles and paths are memoized).
    if (orphans.stopped) deferred++
    const degraded = list.all.filter((h) => idx.cursor[h.composerId]?.trackingMissing === true).length
    if (list.all.length > 0 && trackingFileAbsent(deps.cursorTrackingDb)) notes.push(TRACKING_ABSENT_NOTE)
    if (degraded > 0) notes.push(`${trackingNote ?? UNAVAILABLE}; ${plural(degraded, 'chat', 'chats')} will be re-read`)
    notes.push(...readNotes)
    if (orphans.unattributed > 0) notes.push(`${plural(orphans.unattributed, 'Cursor transcript', 'Cursor transcripts')} unattributed (its project folder could not be found)`)
    if (orphans.skipped > 0) notes.push(`${plural(orphans.skipped, 'Cursor transcript entry', 'Cursor transcript entries')} could not be read and ${orphans.skipped === 1 ? 'was' : 'were'} skipped`)
    if (pending > 0) notes.push(`${plural(pending, 'Cursor chat is', 'Cursor chats are')} still being indexed`)
    return {
      diag: { found: true, ...(notes.length ? { notes } : {}) } as SourceDiag,
      sessions: [...fromDb.sessions, ...orphans.sessions], excluded: fromDb.excluded + orphans.excluded, excludedKeys: [...fromDb.excludedKeys, ...orphans.excludedKeys], pending, deferred,
    }
  }

  return {
    listStale, readStale, prune, collect,
    pending: (): number => pendingIds.size,
    /** A failed read is only a reason to retry when the DB exists (a missing Cursor is a normal setup). */
    transientFailure: (): boolean => failure !== null && !failure.absent,
    /** Why the source is down right now, or null. Also forgets a "not found" once the file exists again. */
    problem(): string | null {
      const missing = cursorDbProblem(deps.cursorStateDb)
      if (missing) return missing
      if (failure?.absent) failure = null
      return failure?.reason ?? null
    },
    failureToken: (): string => (failure ? token(failure.reason) : '0'),
    /** Composers in the index whose tracking data is missing (they are re-read later). */
    degraded: (): number => Object.values(host.index().cursor).filter((e) => e.trackingMissing === true).length,
    /** The quiet retry pass found nothing to read: look again after one base interval, not on the next poll. */
    deferRetry(): void {
      trackingRetryAt = Math.max(trackingRetryAt, deps.now() + TRACKING_RETRY_BASE_MS)
    },
    retryDue(): boolean {
      const entries = Object.values(host.index().cursor)
      if (deps.now() >= trackingRetryAt && entries.some((e) => e.trackingMissing === true)) return true
      // Absent is stable: it only becomes due when the file shows up, and then it honors the same backoff.
      return deps.now() >= trackingRetryAt && entries.some((e) => e.trackingAbsent === true) && !trackingFileAbsent(deps.cursorTrackingDb)
    },
  }
}

export type CursorSource = ReturnType<typeof createCursorSource>
