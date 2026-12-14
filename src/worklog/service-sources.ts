import { join } from 'node:path'
import type { WorklogDeps } from './deps.js'
import type { Diagnostics, ProjectRef, SourceSession } from './types.js'
import { createClaudeStamp, statOf } from './service-sources-claude-stamp.js'
import { excludeContextOf, isExcludedPath, refFor, resolveProjectRoot } from './project-root.js'
import { emptyIndex, loadIndex, saveIndex, type IndexData } from './index-cache.js'
import {
  claudeProjectsStatus, createClaudeCache, listClaudeFilesCached, readClaudeFile, readClaudeSessions,
  type ClaudeFileRef, type DirFailure, type FileSummary, type Listed,
} from './sources/claude.js'
import { createClaudeReader } from './service-sources-claude-read.js'
import { createCursorSource, TRACKING_RETRY_PASS_CAP } from './service-sources-cursor.js'
import { createTranscriptStamp } from './service-sources-cursor-stamp.js'
import { logStatKey, statReportLog, type LogStat } from './report-stat.js'

// Source collection for the work log service (Decision 1 split rule): Claude +
// Cursor reading, the persisted index, background indexing progress and the
// status change stamp. All I/O location choices come from the injected deps.

export type SourceDiag = Diagnostics['sources']['claude']
export interface Indexing { done: boolean; percent: number }
export interface CollectResult {
  sessions: SourceSession[]
  /** Distinct excluded projects over all sources (a project excluded in two sources counts once). */
  excluded: number
  /** True when the inline time budget left transcripts or Cursor chats unread: the data is incomplete until the background pass catches up. */
  partial: boolean
  /** The distinct keys behind `excluded` (the service adds the report log's before counting). */
  excludedKeys: string[]
  /** Cache-level problems (index load/save), independent of which sources were found. */
  general: string[]
  sources: Diagnostics['sources']
  indexing: Indexing
  /** The one stat of the report log this request made; pass it to the report reader. */
  reportLogStat: LogStat
  /** When the Claude directory listing behind `sessions` started; absent for collectors that do not list (treated as fresh). */
  listedAt?: number
}
export interface CollectOptions {
  /** Do not use a Claude directory listing taken before this time (epoch ms): the sources are known to have changed since. */
  minListedAt?: number
}
export interface SourceStatus {
  sources: Diagnostics['sources']
  indexing: Indexing
  /** Changes whenever a source file, a Cursor DB or agent transcript, the report log or the indexing state changes (stat calls only). */
  stamp: string
  reportLog: { path: string; exists: boolean }
  /** The one stat of the report log this request made; pass it to the report reader. */
  reportLogStat: LogStat
}
export interface CollectorOptions {
  /** Test seam: the transcript reader (counts re-reads). */
  readClaude?: typeof readClaudeFile
  /** How long one request may spend reading not-yet-indexed Cursor composers. */
  inlineBudgetMs?: number
  /** Test seam: false skips the background warm-up pass (indexing then counts as done). Default true. */
  background?: boolean
  /** Pauses between warm-up retries after a transient Cursor failure (also the bound on their number). */
  retryDelaysMs?: number[]
}
export interface SourceCollector {
  collect(window: { start: number; end: number }, opts?: CollectOptions): Promise<CollectResult>
  status(): Promise<SourceStatus>
  /** Resolves when the background index pass has finished (never rejects). */
  settled(): Promise<void>
  /** Persists the index now instead of waiting for the 2 s debounce. A no-op after close(). */
  flush(): void
  /** Stops the background work (no new pass, the retry pause is cancelled, nothing is saved afterwards) after one last save. */
  close(): void
}

export const INDEX_FILE = 'worklog-index-v2.json'
export const INLINE_BUDGET_MS = 3000
const SAVE_DEBOUNCE_MS = 2000
/** A warm-up pass that failed on a busy Cursor DB is retried after these pauses, then given up on (inline reads still recover). */
const RETRY_DELAYS_MS = [1000, 3000, 10_000, 30_000, 60_000]
/** Stamp granularity of the indexing percent. */
const PERCENT_BUCKET = 5
const yieldTurn = () => new Promise<void>((r) => setImmediate(r))
const INDEXING_FAILED = 'background indexing failed; some data may be incomplete'
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function createSourceCollector(deps: WorklogDeps, opts: CollectorOptions = {}): SourceCollector {
  const projectsDir = join(deps.claudeDir, 'projects')
  const indexPath = join(deps.cacheDir, INDEX_FILE)
  const readImpl = opts.readClaude ?? readClaudeFile
  const inlineBudgetMs = opts.inlineBudgetMs ?? INLINE_BUDGET_MS
  const ctx = excludeContextOf(deps)
  const isExcluded = (path: string): boolean => isExcludedPath(path, ctx)
  const claudeCache = createClaudeCache()
  const progress = { done: false, total: 0, processed: 0 }
  let index: IndexData | null = null
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let background: Promise<void> | null = null
  let backgroundRunning = false
  let closed = false
  let indexingFailed = false
  let cancelPause: (() => void) | null = null
  const saveFailuresLogged = new Set<string>()
  /** Cache-level problems (index load/save); reported as top-level general diagnostics until a save succeeds. */
  const generalNotes = new Set<string>()
  /** Index load notes (corrupt or foreign index) no response has carried yet: a successful save keeps them until one has. */
  const unseenLoadNotes = new Set<string>()

  // ---- persisted index -------------------------------------------------
  function loaded(): IndexData {
    if (index) return index
    index = loadIndex(indexPath, (n) => { generalNotes.add(n); unseenLoadNotes.add(n) })
    for (const [file, e] of Object.entries(index.claude)) claudeCache.summaries.set(`${file}:${e.size}:${e.mtimeMs}`, e.summary)
    return index
  }
  function flush(): void {
    if (!closed) persist()
  }
  function persist(): void {
    if (timer) { clearTimeout(timer); timer = null }
    if (!dirty || !index) return
    dirty = false
    try {
      saveIndex(indexPath, index)
      // The cache works again (or was rebuilt): its load/save problems are over, and the next one is news again.
      for (const n of [...generalNotes]) if (!unseenLoadNotes.has(n)) generalNotes.delete(n)
      saveFailuresLogged.clear()
    } catch (err) {
      // The index is only a cache: a read-only or full cache dir must never fail a request.
      // Only filesystem errors are tolerated; anything else is a bug and propagates.
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (!/^E[A-Z0-9]+$/.test(code)) {
        dirty = true
        throw err
      }
      dirty = true // keep the data; a later flush retries
      if (!saveFailuresLogged.has(code)) {
        saveFailuresLogged.add(code)
        generalNotes.add(`index cache could not be saved (${code})`)
        console.error(`[worklog] index cache could not be saved (${code})`)
      }
    }
  }
  function markDirty(): void {
    dirty = true
    if (timer || closed) return
    timer = setTimeout(() => {
      timer = null
      // A throw inside a timer would be an uncaught exception that takes the whole server down.
      try { flush() } catch (err) { console.error('[worklog] index cache save failed:', err) }
    }, SAVE_DEBOUNCE_MS)
    timer.unref?.()
  }

  /** The transcript reader every code path shares: persists clean summaries, honors the inline budget, fills what it left. */
  const reader = createClaudeReader({ read: readImpl, index: loaded, markDirty, cache: claudeCache, closed: () => closed, yieldTurn, now: deps.now })

  async function cachedList(sinceMs: number): Promise<Listed> {
    return listClaudeFilesCached(claudeCache, projectsDir, sinceMs, deps.now)
  }

  const claudeStamp = createClaudeStamp(projectsDir, deps.now)
  const transcriptStamp = createTranscriptStamp(deps.cursorBaseDir, deps.now)

  // ---- Cursor (stale test, failure state, pending count: one place) --------
  const cursor = createCursorSource({ deps, index: loaded, markDirty, isExcluded, inlineBudgetMs })

  // ---- background indexing --------------------------------------------
  const percent = (): number => (progress.total === 0 ? (progress.done ? 100 : 0) : Math.min(100, Math.floor((100 * progress.processed) / progress.total)))

  /** The one indexing state: status() and collect() both report this. */
  function indexingNow(): Indexing {
    const done = progress.done && cursor.pending() === 0 && reader.pending() === 0
    return { done, percent: done ? 100 : Math.min(percent(), 99) }
  }

  /** Sleeps `ms`, or less when close() cancels it. */
  const pause = (ms: number) => new Promise<void>((resolve) => {
    if (closed) { resolve(); return }
    const t = setTimeout(done, ms)
    t.unref?.()
    function done(): void { clearTimeout(t); cancelPause = null; resolve() }
    cancelPause = done
  })

  /** One warm-up pass over everything not indexed yet. retry = Cursor failed transiently (busy DB). */
  async function runIndexing(): Promise<{ retry: boolean }> {
    const idx = loaded()
    const listed = await cachedList(0)
    const pendingClaude = listed.found
      ? listed.files.filter((f) => !claudeCache.summaries.has(`${f.file}:${f.size}:${f.mtimeMs}`)).sort((a, b) => b.mtimeMs - a.mtimeMs)
      : []
    const stale = await cursor.listStale(0)
    progress.total = pendingClaude.length + stale.stale.length
    progress.processed = 0
    for (const ref of pendingClaude) {
      if (closed) return { retry: false }
      await reader.readAndIndex(ref)
      progress.processed++
      await yieldTurn()
    }
    const readOk = stale.found && stale.stale.length > 0
      ? await cursor.readStale(stale.stale, { shouldStop: () => closed, onEntry: () => { progress.processed++ } })
      : true
    if (closed) return { retry: false }
    // Entries of files and composers that no longer exist would otherwise live forever.
    if (listed.found) {
      const live = new Set(listed.files.map((f) => f.file))
      for (const file of Object.keys(idx.claude)) if (!live.has(file) && listed.unreadable + listed.broken === 0) delete idx.claude[file]
    }
    if (stale.found) cursor.prune(stale.all)
    markDirty()
    // Only this pass's own failure is a reason to retry; a failure left by an earlier pass was cleared by the success.
    return { retry: (!stale.found || !readOk) && cursor.transientFailure() }
  }

  async function warmUp(): Promise<void> {
    const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS
    for (let attempt = 0; !closed; attempt++) {
      let retry = false
      try {
        retry = (await runIndexing()).retry
        indexingFailed = false
      } catch (err) {
        // A thrown pass leaves partial data: say so and try again a bounded number of times.
        console.error('[worklog] background indexing failed:', err)
        indexingFailed = true
        retry = true
      }
      // closed may have flipped during the pass: a closed collector must not sleep through a retry delay.
      if (closed || !retry || attempt >= delays.length) break
      await pause(delays[attempt]!)
    }
    progress.done = true
  }

  /** Re-reads composers whose tracking data was unavailable, once their backoff has elapsed. Quiet: no progress changes. */
  async function retryTracking(): Promise<void> {
    try {
      const stale = await cursor.listStale(0)
      if (stale.found) {
        // A composer that no longer exists can never be re-read: drop it so it stops counting as due.
        cursor.prune(stale.all)
        markDirty()
        if (stale.stale.length > 0) await cursor.readStale(stale.stale.slice(0, TRACKING_RETRY_PASS_CAP), { shouldStop: () => closed })
        else cursor.deferRetry()
      } else {
        // The state DB cannot be listed right now: wait one backoff instead of retrying on the next poll.
        cursor.deferRetry()
      }
    } catch (err) {
      console.error('[worklog] cursor retry failed:', err)
      cursor.deferRetry()
    }
  }

  function ensureIndexing(): Promise<void> {
    if (closed) return background ?? Promise.resolve()
    if (opts.background === false) {
      progress.done = true
      return Promise.resolve()
    }
    if (!backgroundRunning && (background === null || (progress.done && cursor.retryDue()))) {
      backgroundRunning = true
      const first = background === null
      background = (first ? warmUp() : retryTracking())
        .finally(() => {
          backgroundRunning = false
          // Nothing awaits this promise except settled(), which promises not to reject; an unhandled rejection would kill the server.
          try { flush() } catch (err) { console.error('[worklog] index cache save failed:', err) }
        })
    }
    return background ?? Promise.resolve()
  }

  function backgroundReadNotes(): string[] {
    const n = reader.failedInBackground()
    return n > 0 ? [`${n} transcript(s) could not be read in the background`] : []
  }

  function reportSource(exists: boolean): SourceDiag {
    // Stat-only placeholder: service.ts replaces it with the report reader's diagnostics (service-reports.ts), which fold the log.
    return exists ? { found: true } : { found: false, reason: 'no report log yet (agents add entries with the tokentracker log command)' }
  }

  const downReasons = (reason: DirFailure): string => ({
    missing: `Claude projects directory not found: ${projectsDir}`,
    unreadable: `permission denied reading ${projectsDir}`,
    broken: `Claude projects directory cannot be read (symlink loop or invalid path): ${projectsDir}`,
    failed: 'Claude projects directory cannot be read',
  })[reason]

  async function collect(window: { start: number; end: number }, collectOpts: CollectOptions = {}): Promise<CollectResult> {
    void ensureIndexing()
    loaded() // seeds the transcript summaries from the persisted index before the first read
    const unresolved = { claude: new Set<string>(), cursor: new Set<string>() }
    const resolverFor = (bucket: Set<string>) => (path: string): ProjectRef => {
      // One poisoned cwd (ELOOP, ENAMETOOLONG, ...) must not fail the day for every
      // project: isolate per path, fall back to the path itself and count it.
      try {
        return resolveProjectRoot(path, deps.probe)
      } catch (err) {
        console.error(`[worklog] could not resolve a project root (${(err as NodeJS.ErrnoException).code ?? 'error'})`)
        bucket.add(path)
        return refFor(path)
      }
    }
    // One inline budget per request, shared by both sources: the rest is read by the background pass, and the response says so.
    const deadline = Date.now() + inlineBudgetMs
    const claude = await readClaudeSessions({
      projectsDir, sinceMs: window.start, untilMs: window.end, resolve: resolverFor(unresolved.claude), isExcluded,
      cache: claudeCache, now: deps.now, read: (ref) => reader.budgeted(ref, deadline),
      ...(collectOpts.minListedAt !== undefined ? { minListedAt: collectOpts.minListedAt } : {}),
    })
    const cur = await cursor.collect(window, resolverFor(unresolved.cursor), deadline)
    const inWindow = (list: SourceSession[]) => list.filter((s) => s.points.some((p) => p >= window.start && p < window.end)).length
    const notes: string[] = []
    if (claude.skippedLongLines > 0) notes.push(`${claude.skippedLongLines} over-long transcript line(s) skipped`)
    if (claude.malformedLines > 0) notes.push(`${claude.malformedLines} malformed or truncated transcript line(s) skipped`)
    if (claude.unreadable > 0) notes.push(`${claude.unreadable} unreadable transcript file(s) or director(ies) skipped (permission denied)`)
    if (claude.broken > 0) notes.push(`${plural(claude.broken, 'entry', 'entries')} could not be read (symlink loop or invalid path)`)
    if (unresolved.claude.size > 0) notes.push(`${unresolved.claude.size} path(s) could not be resolved`)
    if (unresolved.cursor.size > 0) cur.diag.notes = [...(cur.diag.notes ?? []), `${unresolved.cursor.size} path(s) could not be resolved`]
    const claudeDiag: SourceDiag = claude.found
      ? { found: true, sessions: inWindow(claude.sessions), ...(notes.length ? { notes } : {}) }
      : { found: false, reason: downReasons(claude.reason ?? 'missing') }
    const cursorDiag: SourceDiag = cur.diag.found ? { ...cur.diag, sessions: inWindow(cur.sessions) } : cur.diag
    const reportLogStat = await statReportLog(deps.reportLogFile)
    const excludedKeys = [...new Set([...claude.excludedKeys, ...cur.excludedKeys])]
    unseenLoadNotes.clear() // every note above is in this response
    return {
      sessions: [...claude.sessions, ...cur.sessions],
      excluded: excludedKeys.length,
      excludedKeys,
      partial: claude.deferred > 0 || cur.deferred > 0,
      general: [...generalNotes, ...(indexingFailed ? [INDEXING_FAILED] : []), ...backgroundReadNotes()],
      sources: { claude: claudeDiag, cursor: cursorDiag, report: reportSource(reportLogStat.state === 'ok') },
      indexing: indexingNow(),
      reportLogStat,
      listedAt: claude.listedAt,
    }
  }

  async function status(): Promise<SourceStatus> {
    void ensureIndexing()
    const probe = await claudeProjectsStatus(projectsDir)
    const cursorProblem = cursor.problem()
    const reportLogStat = await statReportLog(deps.reportLogFile)
    const logExists = reportLogStat.state === 'ok'
    const claudeM = await claudeStamp()
    // Cursor runs SQLite in WAL mode: writes land in the -wal file long before a checkpoint touches the main file.
    const mtimes = async (p: string) => Math.max((await statOf(p)).mtimeMs, (await statOf(`${p}-wal`)).mtimeMs)
    const stateM = await mtimes(deps.cursorStateDb)
    const trackM = await mtimes(deps.cursorTrackingDb)
    const transcriptsM = await transcriptStamp.mtime()
    const indexing = indexingNow()
    const bucket = Math.floor(indexing.percent / PERCENT_BUCKET) * PERCENT_BUCKET
    return {
      sources: {
        claude: probe.found ? { found: true } : { found: false, reason: downReasons(probe.reason ?? 'missing') },
        cursor: cursorProblem ? { found: false, reason: cursorProblem } : { found: true },
        report: reportSource(logExists),
      },
      indexing,
      stamp: `${claudeM}:${stateM}:${trackM}:${logStatKey(reportLogStat)}:${indexing.done}:${cursor.pending()}:${reader.pending()}:${reader.generation()}:${bucket}:${cursor.degraded()}:${cursor.failureToken()}:${transcriptsM}`,
      reportLog: { path: deps.reportLogFile, exists: logExists },
      reportLogStat,
    }
  }

  function close(): void {
    if (closed) return
    try {
      persist() // the last save, while saving is still allowed
    } finally {
      // A save that throws (a bug, not a filesystem error) must still end the background work.
      closed = true
      if (timer) { clearTimeout(timer); timer = null }
      cancelPause?.()
    }
  }

  return { collect, status, settled: async () => { await (background ?? Promise.resolve()); await reader.settled() }, flush, close }
}
