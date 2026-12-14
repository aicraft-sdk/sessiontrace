import type { IndexData } from './index-cache.js'
import type { ClaudeCache, ClaudeFileRef, FileSummary, readClaudeFile } from './sources/claude.js'

// Transcript reading for the source collector (Decision 1 split rule): one
// shared reader that persists clean summaries, de-duplicates concurrent reads of
// the same file version, enforces the per-request inline time budget and fills
// whatever the budget left unread in the background, so a refetch completes.

export interface ClaudeReaderHost {
  /** The transcript reader (the test seam of CollectorOptions.readClaude). */
  read: typeof readClaudeFile
  /** The persisted index (loaded lazily by the owner). */
  index: () => IndexData
  markDirty: () => void
  cache: ClaudeCache
  closed: () => boolean
  /** Lets other work run between two background reads. */
  yieldTurn: () => Promise<void>
  /** Clock for the retry back-off of failing files (the injected deps clock). */
  now: () => number
}

export interface ClaudeReader {
  /** Reads (or joins the running read of) one transcript version and records it in the index and the in-memory cache. */
  readAndIndex(ref: ClaudeFileRef): Promise<FileSummary>
  /** readAndIndex limited by an epoch-ms deadline: null = out of time, the file is queued for the background fill. */
  budgeted(ref: ClaudeFileRef, deadline: number): Promise<FileSummary | null>
  /** Files queued by the budget and not read yet. */
  pending(): number
  /** Distinct files whose background read failed and has not succeeded since (feeds one general diagnostic note). */
  failedInBackground(): number
  /** Counts finished background reads: it moves the status stamp, so a page that was partial refetches once the fill is done. */
  generation(): number
  /** Resolves when the queue is empty (never rejects). */
  settled(): Promise<void>
}

const keyOf = (r: ClaudeFileRef): string => `${r.file}:${r.size}:${r.mtimeMs}`
/** A file whose read failed is not read again before this much time has passed. */
export const READ_RETRY_MS = 60_000
/** cf:shortcut: the failure memory is capped; the oldest entries are forgotten first (they only cost one more read attempt). */
const MAX_FAILED = 200
const ERRNO_CODE = /^E[A-Z0-9]+$/

/** What a skipped file looks like to the source reader: counted as a broken entry, never cached. */
const brokenSummary = (): FileSummary => ({ isSidechain: false, cwdPoints: new Map(), skippedLongLines: 0, malformedLines: 0, unreadable: 0, broken: 1 })

export function createClaudeReader(host: ClaudeReaderHost): ClaudeReader {
  const inflight = new Map<string, Promise<FileSummary>>()
  const deferred = new Map<string, ClaudeFileRef>()
  const failed = new Map<string, { file: string; retryAt: number; background: boolean }>()
  let filling: Promise<void> | null = null
  let fills = 0

  function readAndIndex(ref: ClaudeFileRef): Promise<FileSummary> {
    const key = keyOf(ref)
    const running = inflight.get(key)
    if (running) return running
    const p = host.read(ref.file).then((summary) => {
      if (!summary.unreadable && !summary.broken) {
        for (const [k, f] of failed) if (f.file === ref.file) failed.delete(k) // a success heals every earlier failure of the file
        host.index().claude[ref.file] = { size: ref.size, mtimeMs: ref.mtimeMs, summary }
        host.cache.summaries.set(key, summary)
        host.markDirty()
      }
      return summary
    }).finally(() => { inflight.delete(key) })
    inflight.set(key, p)
    return p
  }

  function remember(ref: ClaudeFileRef, background: boolean): void {
    const key = keyOf(ref)
    failed.delete(key)
    failed.set(key, { file: ref.file, retryAt: host.now() + READ_RETRY_MS, background })
    while (failed.size > MAX_FAILED) failed.delete(failed.keys().next().value as string)
  }

  /** True while a failed file is still in its back-off. */
  const backingOff = (ref: ClaudeFileRef): boolean => {
    const f = failed.get(keyOf(ref))
    return f !== undefined && host.now() < f.retryAt
  }

  /** Reads the queue one file at a time, newest first as queued; a failing file is logged and remembered (retried after READ_RETRY_MS, named in the diagnostics meanwhile). */
  function fill(): Promise<void> {
    if (filling) return filling
    filling = (async () => {
      try {
        while (!host.closed() && deferred.size > 0) {
          const [key, ref] = deferred.entries().next().value as [string, ClaudeFileRef]
          try {
            await readAndIndex(ref)
          } catch (err) {
            console.error('[worklog] background transcript read failed:', err)
            remember(ref, true)
          } finally {
            deferred.delete(key)
            fills++
          }
          await host.yieldTurn()
        }
      } finally {
        // No await between the loop check and this line: a file queued meanwhile is seen by the loop, never lost.
        filling = null
      }
    })()
    return filling
  }

  function defer(ref: ClaudeFileRef): void {
    if (backingOff(ref)) return // already failed: not an invisible one-read-per-request retry loop
    deferred.set(keyOf(ref), ref)
    void fill()
  }

  async function budgeted(ref: ClaudeFileRef, deadline: number): Promise<FileSummary | null> {
    if (backingOff(ref)) return brokenSummary()
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      defer(ref)
      return null
    }
    const p = readAndIndex(ref)
    p.catch(() => undefined) // when the timer wins, a later failure of this read is the fill's business, not an unhandled rejection
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), remaining)
      timer.unref?.()
    })
    try {
      const got = await Promise.race([p, timeout])
      if (got === null) defer(ref)
      return got
    } catch (err) {
      // A filesystem failure of one transcript is a skipped, counted entry; anything else is a bug and propagates.
      if (!ERRNO_CODE.test((err as NodeJS.ErrnoException).code ?? '')) throw err
      console.error(`[worklog] transcript could not be read (${(err as NodeJS.ErrnoException).code})`)
      remember(ref, false)
      return brokenSummary()
    } finally {
      clearTimeout(timer)
    }
  }

  return { readAndIndex, budgeted, pending: () => deferred.size, failedInBackground: () => new Set([...failed.values()].filter((f) => f.background).map((f) => f.file)).size, generation: () => fills, settled: () => filling ?? Promise.resolve() }
}
