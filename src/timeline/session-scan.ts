import { createHash } from 'crypto'
import { sep } from 'path'
import { MAX_SESSION_FILE_BYTES, SessionReadError, warn } from '../fs-utils.js'
import { listEventFiles, streamEventFile, type EventFile, type ListReport } from './store.js'
import { readCloudRegistry } from '../cloud-sessions.js'
import { listClaudeTranscripts, streamSessionEvents, type TranscriptFile } from './synthesize.js'
import { isTurnEnd, type TimelineEvent } from './types.js'

// Bounded-memory replacement for "load every event, then group": the Claude transcripts AND the
// live-capture files (which reach GBs on a long-lived install) are streamed one file at a time
// into small per-session aggregates, cached by file stat, so a multi-GB history costs one cold
// pass and repeat calls only re-read files that changed.

export type SessionSummary = {
  sessionId: string
  projectId: string
  cwd: string
  firstTs: string
  lastTs: string
  eventCount: number
  lastHookType: string
  hasStop: boolean
  isLive: boolean
  hasLiveCapture: boolean
  origin?: 'claude-web' // set for sessions brought home with `sessiontrace import`
}

export type TimelineQuery = { since?: string; until?: string; session?: string }

export type ScanStats = {
  scans: number // full scans actually run (single-flight joins do not count)
  filesRead: number // transcripts and live files parsed, cumulative
  lastFilesRead: number
  lastFilesCached: number
  eventsSeen: number // events (synthesized and live) streamed through the aggregator, cumulative
  peakRetained: number // most events held at once by a summary scan: always the one in flight
  timelineFilesRead: number // files opened by timeline() (not the summary scan), cumulative
  cachedKeys: number // live dedupe keys kept (8 bytes each)
  cachedTranscriptKeys: number // hashes of each transcript's tool ids kept (8 bytes each): the only other per-event data that outlives a file
  cachedFiles: number
  cachedSessions: number
}

// Mutable out-param so the array-returning calls can also say "this answer may be incomplete".
export type ScanMeta = { partial: boolean }
export type TimelineOptions = { signal?: AbortSignal; meta?: ScanMeta }

export type ScannerDeps = {
  listLive?: (report?: ListReport) => AsyncIterable<EventFile>
  listFiles?: (report?: ListReport) => AsyncIterable<TranscriptFile>
  maxCacheEntries?: number // transcript entries kept; live captures are exempt (see maxLiveEntries)
  maxLiveEntries?: number
  maxTimelineBytes?: number
  nowMs?: () => number
  negativeTtlMs?: number
}

export class TimelineAbortedError extends Error {
  constructor() {
    super('timeline scan aborted')
    this.name = 'AbortError'
  }
}

export class TimelineTooLargeError extends Error {
  readonly code = 'timeline_too_large'
  constructor(readonly limitBytes: number) {
    super(`timeline response would exceed ${Math.round(limitBytes / 1048576)} MiB; narrow it with ?since=, ?until= or ?session=`)
    this.name = 'TimelineTooLargeError'
  }
}

export const DEFAULT_MAX_TIMELINE_BYTES = 128 * 1024 * 1024
// 24 h, not 7 days: a heavy install writes about 25 MB of timeline JSON a day (7 days is ~170 MB, past the cap below).
export const DEFAULT_TIMELINE_WINDOW_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_CACHE_ENTRIES = 50_000
// Live-capture entries hold only hashed keys and are never evicted by the transcript cap (losing one loses
// the dedupe keys a later delete would need to invalidate). This independent bound is the memory backstop.
const DEFAULT_MAX_LIVE_ENTRIES = 50_000
const DEFAULT_NEGATIVE_TTL_MS = 5000
const MAX_NEGATIVE_ENTRIES = 1000

// A session is "live" if its most recent event is recent (10 minutes) AND no Stop hook has
// fired. Conservative on purpose: a session open in Claude Code without tool activity for
// longer looks idle in the timeline; a Stop event always wins.
const LIVE_THRESHOLD_MS = 10 * 60 * 1000

// Same ordering as the retired `a.ts.localeCompare(b.ts)`, with a code-unit fast path for the
// common case of equal-length ISO strings (where both orders agree) because a localeCompare per
// streamed event would dominate the scan.
export function cmpTs(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === b.length) return a < b ? -1 : 1
  return a.localeCompare(b)
}

// Position of an event in the retired concatenated list [live files in order..., synthesized in
// walk order...]: ties on ts were resolved by it (stable sort), so aggregates resolve them the same way.
type Pos = { ts: string; src: number; file: number; idx: number }
function posCmp(a: Pos, b: Pos): number {
  return cmpTs(a.ts, b.ts) || a.src - b.src || a.file - b.file || a.idx - b.idx
}

type Part = {
  sessionId: string
  projectId: string
  cwd: string // of the first event
  first: { ts: string; idx: number }
  last: { ts: string; idx: number; hookType: string }
  count: number
  hasStop: boolean
  hasLive: boolean
}
type Entry = {
  sig: string
  sessions: string[] // every sessionId seen in the file (also when all its events were deduped away)
  parts: Part[]
  // Live files: sorted unique hashes of every tool dedupe key in the file, ALL sessions together:
  // dedupe is global (`hookType:toolUseId`), as it was before the streaming rewrite.
  keys: Float64Array | null
  // Transcripts: sorted unique hashes of every keyed event BEFORE dedupe. Never used to dedupe; only
  // to tell, when live keys change, whether this transcript's aggregate could now differ.
  hashes: Float64Array | null
  skipped: boolean // oversize: never readable, remembered so it is not retried but still reported partial
}
type Agg = {
  sessionId: string
  projectId: string
  cwd: string
  first: Pos
  last: Pos
  lastHookType: string
  count: number
  hasStop: boolean
  hasLive: boolean
}
type FileRef<T> = { ref: T; sessions: string[] }
type Snapshot = {
  aggs: Agg[]
  files: Array<FileRef<TranscriptFile>>
  live: Array<FileRef<EventFile>>
  partial: boolean
  liveHas: (h: number) => boolean
  listing: string // fingerprint of every transcript and live file the scan listed (see listingFingerprint)
}

const sigOf = (f: { size: number; mtimeMs: number; ino: number; dev: number }): string => `${f.size}:${f.mtimeMs}:${f.ino}:${f.dev}`
// Count, newest mtime and total size of a listing: cheap, and any added, removed, appended or
// rewritten file moves at least one of them. Equality means "the same files as when I looked".
class ListingFingerprint {
  private n = 0
  private maxMtime = 0
  private bytes = 0
  add(f: { size: number; mtimeMs: number }): void { this.n++; this.maxMtime = Math.max(this.maxMtime, f.mtimeMs); this.bytes += f.size }
  toString(): string { return `${this.n}:${this.maxMtime}:${this.bytes}` }
}
const keyOf = (e: Pick<TimelineEvent, 'hookType' | 'toolUseId'>): string | null =>
  e.toolUseId ? `${e.hookType}:${e.toolUseId}` : null

// 53-bit hash (two FNV-1a lanes) of a dedupe key. A collision needs two different tool ids to
// collide among a few million keys, about 1e-4 at worst and 1e-9 for a typical store; it would drop
// one synthesized event.
function hashKey(s: string): number {
  let h1 = 0x811c9dc5
  let h2 = 0x9747b28c
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ c, 0x85ebca6b)
  }
  return (h1 >>> 0) * 2097152 + (h2 >>> 11)
}
function hasHash(arr: Float64Array, h: number): boolean {
  let lo = 0
  let hi = arr.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const v = arr[mid]!
    if (v === h) return true
    if (v < h) lo = mid + 1; else hi = mid - 1
  }
  return false
}
function sortedUnique(list: number[]): Float64Array {
  const arr = Float64Array.from(list).sort()
  let n = 0
  for (let i = 0; i < arr.length; i++) if (i === 0 || arr[i] !== arr[i - 1]) arr[n++] = arr[i]!
  return arr.slice(0, n)
}
// Hashes in exactly one of two sorted arrays: what an appended or rewritten live file changed.
// Stops and returns false once `into` outgrows `limit` (a cold scan "changes" every live key).
function symmetricDiff(a: Float64Array | null, b: Float64Array | null, into: Set<number>, limit: number): boolean {
  const x = a ?? new Float64Array(0)
  const y = b ?? new Float64Array(0)
  let i = 0
  let j = 0
  while (i < x.length || j < y.length) {
    if (into.size > limit) return false
    if (j >= y.length || (i < x.length && x[i]! < y[j]!)) into.add(x[i++]!)
    else if (i >= x.length || y[j]! < x[i]!) into.add(y[j++]!)
    else { i++; j++ }
  }
  return into.size <= limit
}
// More changed live keys than this and tracking them costs more than re-reading every transcript would save.
const MAX_PENDING_KEYS = 200_000
// Does any changed live key occur among a transcript's own key hashes?
function intersects(hashes: Float64Array, changed: Set<number>): boolean {
  if (changed.size === 0 || hashes.length === 0) return false
  if (changed.size * 8 <= hashes.length) {
    for (const h of changed) if (hasHash(hashes, h)) return true
    return false
  }
  for (let i = 0; i < hashes.length; i++) if (changed.has(hashes[i]!)) return true
  return false
}

// The real serialized size of one array element (JSON text plus its separator), so the response cap
// means "bytes on the wire", not a guess: keys, ids and the escaping of the two JSON-string fields all count.
function serializedBytes(e: TimelineEvent): number {
  return Buffer.byteLength(JSON.stringify(e)) + 1
}

// An event that only hook capture writes. Claude Code sessions are marked by SessionStart or Stop (the other hook
// events can also be reconstructed from a transcript). Every Cursor event comes from a hook, and Cursor cloud agents
// never send sessionStart, so a running cloud session would otherwise show as historical until its first stop.
function isLiveMarker(e: TimelineEvent): boolean {
  return e.hookType === 'SessionStart' || isTurnEnd(e.hookType) || (typeof e.sessionId === 'string' && e.sessionId.startsWith('cursor-'))
}

function newPart(e: TimelineEvent, idx: number): Part {
  return {
    sessionId: e.sessionId, projectId: e.projectId, cwd: e.cwd,
    first: { ts: e.ts, idx }, last: { ts: e.ts, idx, hookType: e.hookType }, count: 1,
    hasStop: isTurnEnd(e.hookType), hasLive: isLiveMarker(e),
  }
}
// Fold one more event (arriving in file order) into its session's part: first keeps the earliest
// (ties: earlier line), last the latest (ties: later line), as the retired stable sort did.
function addToPart(p: Part, e: TimelineEvent, idx: number): void {
  p.count++
  if (isTurnEnd(e.hookType)) p.hasStop = true
  if (isLiveMarker(e)) p.hasLive = true
  if (cmpTs(e.ts, p.first.ts) < 0) { p.first = { ts: e.ts, idx }; p.projectId = e.projectId; p.cwd = e.cwd }
  if (cmpTs(e.ts, p.last.ts) >= 0) { p.last = { ts: e.ts, idx, hookType: e.hookType } }
}

export class SessionScanner {
  readonly stats: ScanStats = {
    scans: 0, filesRead: 0, lastFilesRead: 0, lastFilesCached: 0, eventsSeen: 0, peakRetained: 0,
    timelineFilesRead: 0, cachedKeys: 0, cachedTranscriptKeys: 0, cachedFiles: 0, cachedSessions: 0,
  }
  private readonly cache = new Map<string, Entry>()
  private flight: Promise<Snapshot> | null = null
  private readonly listLive: (report?: ListReport) => AsyncIterable<EventFile>
  private readonly listFiles: (report?: ListReport) => AsyncIterable<TranscriptFile>
  private readonly maxCacheEntries: number
  private readonly maxLiveEntries: number
  private readonly maxTimelineBytes: number
  private readonly nowMs: () => number
  private readonly negativeTtlMs: number
  // unknown ?session= id -> expiry (ms) and the listing fingerprint the verdict was made against: the
  // entry only answers while the files on disk are still the ones it was made from.
  private readonly negative = new Map<string, { until: number; listing: string }>()
  // Live keys that were added, removed or rewritten since the transcripts were last validated against
  // them. A cached transcript is re-read only if one of its own tool ids is among them: dedupe is global,
  // so ANY live file can change the result for a transcript, but almost never does. Cleared once a scan
  // has validated every transcript against it.
  private pendingChanged = new Set<number>()
  // Re-read every transcript. Set when a live entry's keys were lost (live-cap eviction) and kept across scans:
  // a scan that evicted a live entry hands it to the next scan (the lost file may be deleted before then), and it
  // is only cleared by a scan that re-read every transcript and evicted no live entry.
  private revalidateAll = false
  private evictedLiveThisScan = false
  private warnedCap = false
  private warnedLiveCap = false
  private liveCount = 0
  private trCount = 0
  private overflowThisScan = 0 // transcripts read this scan that did not fit the cap (re-read again next call)
  private touched = new Set<string>() // paths hit, read or stored in the current scan: never evicted by it
  private mergedLive: { fp: string; arr: Float64Array } | null = null

  constructor(deps: ScannerDeps = {}) {
    this.listLive = deps.listLive ?? ((report) => listEventFiles(undefined, report))
    this.listFiles = deps.listFiles ?? listClaudeTranscripts
    this.maxCacheEntries = deps.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES
    this.maxLiveEntries = deps.maxLiveEntries ?? DEFAULT_MAX_LIVE_ENTRIES
    this.maxTimelineBytes = deps.maxTimelineBytes ?? DEFAULT_MAX_TIMELINE_BYTES
    this.nowMs = deps.nowMs ?? Date.now
    this.negativeTtlMs = deps.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS
  }

  async summaries(now: Date = new Date(), meta?: ScanMeta): Promise<SessionSummary[]> {
    const { aggs, partial } = await this.snapshot()
    if (meta) meta.partial = partial
    const cloud = readCloudRegistry()
    const out: SessionSummary[] = aggs.map((a) => {
      const lastMs = Date.parse(a.last.ts)
      const recent = !Number.isNaN(lastMs) && now.getTime() - lastMs <= LIVE_THRESHOLD_MS
      return {
        sessionId: a.sessionId,
        projectId: a.projectId,
        cwd: a.cwd,
        firstTs: a.first.ts,
        lastTs: a.last.ts,
        eventCount: a.count,
        lastHookType: a.lastHookType,
        hasStop: a.hasStop,
        isLive: recent && !a.hasStop,
        hasLiveCapture: a.hasLive,
        ...(cloud[a.sessionId] ? { origin: cloud[a.sessionId]!.origin } : {}),
      }
    })
    // aggs are already in first-appearance order, which is the group order the retired path sorted from.
    out.sort((a, b) => cmpTs(b.lastTs, a.lastTs))
    return out
  }

  // Events for the timeline views. Without a session, files whose mtime predates `since` are
  // skipped and lines outside the window are never turned into events. With a session, only the
  // files that contain it (known from the summary scan) are read. `opts.signal` stops the walk
  // between files and lines (a client that went away); `opts.meta.partial` reports an incomplete view.
  async timeline(q: TimelineQuery = {}, opts: TimelineOptions = {}): Promise<TimelineEvent[]> {
    const { signal } = opts
    const aborted = (): void => { if (signal?.aborted) throw new TimelineAbortedError() }
    aborted()
    const inWindow = (ts: string): boolean => !(q.since && ts < q.since) && !(q.until && ts > q.until)
    const wanted = (e: TimelineEvent): boolean => inWindow(e.ts) && (!q.session || e.sessionId === q.session)
    const sinceMs = q.since ? Date.parse(q.since) : NaN
    const fresh = (f: { mtimeMs: number }): boolean => Number.isNaN(sinceMs) || f.mtimeMs >= sinceMs

    if (q.session) {
      const hit = this.negative.get(q.session)
      if (hit) {
        if (hit.until > this.nowMs() && await this.currentListing(aborted) === hit.listing) { aborted(); if (opts.meta) opts.meta.partial = false; return [] }
        this.negative.delete(q.session)
      }
    }

    let partial = false
    const unreadable = new Set<string>()
    const report: ListReport = {
      unreadable: (path, code) => {
        if (unreadable.has(path)) return
        unreadable.add(path)
        partial = true
        warn(`timeline: cannot read ${path}: ${code}`)
      },
    }
    let liveFiles: EventFile[] = []
    let files: TranscriptFile[] = []
    let liveHas: ((h: number) => boolean) | null = null
    if (q.session) {
      const snap = await this.snapshot()
      aborted()
      if (snap.partial) partial = true
      liveFiles = snap.live.filter((f) => f.sessions.includes(q.session!)).map((f) => f.ref)
      files = snap.files.filter((f) => f.sessions.includes(q.session!)).map((f) => f.ref)
      liveHas = snap.liveHas
      if (!snap.partial && liveFiles.length === 0 && files.length === 0) this.rememberUnknown(q.session, snap.listing)
    } else {
      for await (const f of this.listLive(report)) { aborted(); if (fresh(f)) liveFiles.push(f) }
      for await (const f of this.listFiles(report)) { aborted(); if (fresh(f)) files.push(f) }
    }

    let budget = this.maxTimelineBytes - 1 // the array's own "[" and "]" less the first element's missing comma
    const take = (e: TimelineEvent): void => {
      budget -= serializedBytes(e)
      if (budget < 0) throw new TimelineTooLargeError(this.maxTimelineBytes)
    }
    const skip = (err: unknown): void => {
      if (!(err instanceof SessionReadError)) throw err
      partial = true
      warn(`timeline: ${err.message}`)
    }
    const out: TimelineEvent[] = []
    // Keys of in-window live events only: the synthesized twin of an out-of-window live event is out of window too.
    const liveKeys = new Set<string>()
    for (const f of liveFiles) {
      aborted()
      this.stats.timelineFilesRead++
      try {
        for await (const e of streamEventFile(f.filePath, { strict: true, ...(signal ? { signal } : {}) })) {
          aborted()
          if (!inWindow(e.ts)) continue
          const k = keyOf(e)
          if (k) liveKeys.add(k)
          if (!wanted(e)) continue
          take(e)
          out.push(e)
        }
      } catch (err) { skip(err) }
      aborted()
    }
    for (const f of files) {
      aborted()
      this.stats.timelineFilesRead++
      try {
        for await (const e of streamSessionEvents(f.filePath, f.projectDir, {
          strict: true,
          ...(signal ? { signal } : {}),
          ...(q.since ? { sinceIso: q.since } : {}),
          ...(q.until ? { untilIso: q.until } : {}),
        })) {
          aborted()
          if (q.session && e.sessionId !== q.session) continue
          const k = keyOf(e)
          if (k && (liveKeys.has(k) || liveHas?.(hashKey(k)))) continue
          take(e)
          out.push(e)
        }
      } catch (err) { skip(err) }
      aborted()
    }
    out.sort((a, b) => cmpTs(a.ts, b.ts))
    if (opts.meta) opts.meta.partial = partial
    return out
  }

  clear(): void {
    this.cache.clear()
    this.liveCount = 0
    this.trCount = 0
    this.negative.clear()
    this.pendingChanged = new Set()
    this.revalidateAll = false
    this.evictedLiveThisScan = false
    this.mergedLive = null
    this.stats.cachedFiles = 0
    this.stats.cachedSessions = 0
    this.stats.cachedKeys = 0
    this.stats.cachedTranscriptKeys = 0
  }

  private rememberUnknown(session: string, listing: string): void {
    if (this.negative.size >= MAX_NEGATIVE_ENTRIES) this.negative.clear()
    this.negative.set(session, { until: this.nowMs() + this.negativeTtlMs, listing })
  }

  // The fingerprint of the stores as they are now: a listing walk, no file is read. null when a listing
  // could not be read in full, which never matches a stored fingerprint.
  private async currentListing(aborted: () => void): Promise<string | null> {
    const fp = new ListingFingerprint()
    let clean = true
    const report: ListReport = { unreadable: () => { clean = false } }
    for await (const f of this.listLive(report)) { aborted(); fp.add(f) }
    for await (const f of this.listFiles(report)) { aborted(); fp.add(f) }
    return clean ? fp.toString() : null
  }

  private snapshot(): Promise<Snapshot> {
    if (this.flight) return this.flight
    const p: Promise<Snapshot> = this.scan().finally(() => {
      if (this.flight === p) this.flight = null
    })
    this.flight = p
    return p
  }

  private remove(path: string): void {
    const e = this.cache.get(path)
    if (!e) return
    this.cache.delete(path)
    if (e.keys) this.liveCount--; else this.trCount--
  }

  // A cache hit counts as use: the entry moves to the back (Map order = least recently used first) and is
  // protected from eviction for the rest of this scan.
  private touch(path: string, entry: Entry): void {
    this.cache.delete(path)
    this.cache.set(path, entry)
    this.touched.add(path)
  }

  // Live entries are exempt from the transcript cap. Past maxLiveEntries the oldest live entry is evicted and its
  // keys are lost, so every transcript is re-read from here on until a scan completes without evicting one.
  // Transcripts: least recently used first, never one touched in this scan; with nothing evictable the new entry
  // is not cached, so a store a little over the cap re-reads only the overflow each call, not every file.
  private store(path: string, entry: Entry): void {
    this.remove(path)
    if (entry.keys) {
      if (this.maxLiveEntries <= 0) { this.liveLost(); return }
      while (this.liveCount >= this.maxLiveEntries) {
        const victim = this.firstEvictable(true)
        if (victim === null) { this.liveLost(); return }
        this.remove(victim)
        this.liveLost()
      }
      this.cache.set(path, entry)
      this.liveCount++
      this.touched.add(path)
      return
    }
    if (this.maxCacheEntries <= 0) { this.overflowThisScan++; return }
    while (this.trCount >= this.maxCacheEntries) {
      const victim = this.firstEvictable(false)
      if (victim === null) { this.overflowThisScan++; return }
      this.remove(victim)
    }
    this.cache.set(path, entry)
    this.trCount++
    this.touched.add(path)
  }

  // Oldest entry of the wanted kind (live: any; transcript: one this scan has not used).
  private firstEvictable(live: boolean): string | null {
    for (const [p, e] of this.cache) {
      if (!!e.keys !== live) continue
      if (!live && this.touched.has(p)) return null // touched entries sit at the back: nothing older is left
      return p
    }
    return null
  }

  private liveLost(): void {
    this.evictedLiveThisScan = true
    this.revalidateAll = true
    this.pendingChanged = new Set()
    if (!this.warnedLiveCap) {
      this.warnedLiveCap = true
      warn(`timeline: live-capture cache is full (${this.maxLiveEntries} files); every call re-reads every transcript until the live files fit again`)
    }
  }

  // Forget a path's entry; when it was a live file its keys count as changed (they are gone from the dedupe set).
  private drop(path: string): void {
    const old = this.cache.get(path)
    if (old?.keys) this.markChanged(old.keys, null)
    this.remove(path)
  }

  // Record the live keys that differ between two versions of a live file. Past MAX_PENDING_KEYS (a cold
  // scan, a huge new capture) the set is dropped and every transcript is re-read instead: always correct, bounded memory.
  private markChanged(before: Float64Array | null, after: Float64Array | null): void {
    if (this.revalidateAll) return
    if (!symmetricDiff(before, after, this.pendingChanged, MAX_PENDING_KEYS)) {
      this.revalidateAll = true
      this.pendingChanged = new Set()
    }
  }

  private mergeLive(contrib: Array<{ sig: string; keys: Float64Array }>): Float64Array {
    const fp = createHash('sha1').update(contrib.map((c) => c.sig).sort().join('\0')).digest('hex')
    if (this.mergedLive?.fp === fp) return this.mergedLive.arr
    let total = 0
    for (const c of contrib) total += c.keys.length
    const arr = new Float64Array(total)
    let at = 0
    for (const c of contrib) { arr.set(c.keys, at); at += c.keys.length }
    arr.sort()
    this.mergedLive = { fp, arr }
    return arr
  }

  // Run one file scan. An oversize file becomes a remembered "skipped" entry; any other read failure
  // is null (nothing new cached: the file is retried next call, never remembered as empty); a file that
  // vanished between listing and read (ENOENT) is 'gone'.
  private async tryRead(path: string, sig: string, isLive: boolean, run: () => Promise<Entry>): Promise<Entry | 'gone' | null> {
    try {
      return await run()
    } catch (err) {
      if (!(err instanceof SessionReadError)) throw err
      if (err.kind === 'oversize') {
        warn(`timeline: skipped oversize file ${path} (${err.code} bytes > cap ${MAX_SESSION_FILE_BYTES})`)
        return { sig, sessions: [], parts: [], keys: isLive ? new Float64Array(0) : null, hashes: isLive ? null : new Float64Array(0), skipped: true }
      }
      if (err.code === 'ENOENT') return 'gone'
      warn(`timeline: read failed for ${path}: ${err.code}`)
      return null
    }
  }

  private async scan(): Promise<Snapshot> {
    this.stats.scans++
    this.touched = new Set()
    this.overflowThisScan = 0
    this.evictedLiveThisScan = false
    this.stats.peakRetained = Math.max(this.stats.peakRetained, 1)

    const aggs = new Map<string, Agg>()
    const merge = (p: Part, src: number, file: number): void => {
      const first: Pos = { ts: p.first.ts, src, file, idx: p.first.idx }
      const last: Pos = { ts: p.last.ts, src, file, idx: p.last.idx }
      const a = aggs.get(p.sessionId)
      if (!a) {
        aggs.set(p.sessionId, {
          sessionId: p.sessionId, projectId: p.projectId, cwd: p.cwd, first, last,
          lastHookType: p.last.hookType, count: p.count, hasStop: p.hasStop, hasLive: p.hasLive,
        })
        return
      }
      a.count += p.count
      a.hasStop ||= p.hasStop
      a.hasLive ||= p.hasLive
      if (posCmp(first, a.first) < 0) { a.first = first; a.projectId = p.projectId; a.cwd = p.cwd }
      if (posCmp(last, a.last) > 0) { a.last = last; a.lastHookType = p.last.hookType }
    }

    const listing = new ListingFingerprint()
    // Entries kept through a transient failure are still part of the answer (the result is flagged partial).
    // They sort after every listed file of their source on a tie.
    let retained = 0
    let read = 0
    let cached = 0
    let partial = false
    const seenPaths = new Set<string>()
    // Paths a listing could not read (not ENOENT): their cached entries are kept and the result is partial.
    const unreadable = new Set<string>()
    const report: ListReport = {
      unreadable: (path, code) => {
        if (unreadable.has(path)) return
        unreadable.add(path)
        warn(`timeline: cannot read ${path}: ${code}`)
      },
    }
    const underUnreadable = (p: string): boolean => {
      for (const u of unreadable) if (p === u || p.startsWith(u + sep)) return true
      return false
    }

    // Live captures first: they win every dedupe, so their keys are needed before any transcript.
    const contrib: Array<{ sig: string; keys: Float64Array }> = []
    const liveRefs: Array<FileRef<EventFile>> = []
    for await (const f of this.listLive(report)) {
      seenPaths.add(f.filePath)
      listing.add(f)
      const sig = sigOf(f)
      const old = this.cache.get(f.filePath)
      let entry: Entry
      if (old && old.sig === sig && old.keys) {
        entry = old
        cached++
        this.touch(f.filePath, old)
      } else {
        const got = await this.tryRead(f.filePath, sig, true, () => this.scanLiveFile(f, sig))
        if (got === 'gone') { this.drop(f.filePath); continue }
        if (!got) {
          // A transient read failure: the file is there, so what we knew of it keeps deduping and counting.
          partial = true
          if (!old?.keys) continue
          for (const part of old.parts) merge(part, 0, liveRefs.length)
          contrib.push({ sig: `${f.filePath}|${old.sig}`, keys: old.keys })
          liveRefs.push({ ref: f, sessions: old.sessions })
          continue
        }
        entry = got
        read++
        this.markChanged(old?.keys ?? null, entry.keys)
        this.store(f.filePath, entry)
      }
      if (entry.skipped) partial = true
      for (const part of entry.parts) merge(part, 0, liveRefs.length)
      contrib.push({ sig: `${f.filePath}|${sig}`, keys: entry.keys! })
      liveRefs.push({ ref: f, sessions: entry.sessions })
    }
    // Live entries not listed this time: a vanished file's keys left the dedupe set (changed); one under
    // an unreadable subtree is still there as far as we know, so it keeps deduping.
    for (const [p, e] of [...this.cache]) {
      if (!e.keys || seenPaths.has(p)) continue
      if (underUnreadable(p)) {
        contrib.push({ sig: `${p}|${e.sig}`, keys: e.keys })
        for (const part of e.parts) merge(part, 0, 1_000_000 + retained++)
      } else this.drop(p)
    }
    let merged: Float64Array | null = null
    const liveHas = (h: number): boolean => {
      merged ??= this.mergeLive(contrib)
      return hasHash(merged, h)
    }

    const fileRefs: Array<FileRef<TranscriptFile>> = []
    for await (const f of this.listFiles(report)) {
      seenPaths.add(f.filePath)
      listing.add(f)
      const sig = sigOf(f)
      const old = this.cache.get(f.filePath)
      let entry: Entry
      if (old && old.sig === sig && !old.keys && !this.revalidateAll && !(old.hashes && intersects(old.hashes, this.pendingChanged))) {
        entry = old
        cached++
        this.touch(f.filePath, old)
      } else {
        const got = await this.tryRead(f.filePath, sig, false, () => this.scanFile(f, sig, liveHas))
        if (got === 'gone') { this.remove(f.filePath); continue }
        if (!got) {
          // A transient read failure: the file is there, so what we knew of it stays in the answer (partial) and the
          // old entry, with its old sig, is retried next call. Not if a live change since means its parts are stale.
          partial = true
          if (old && !old.keys && !this.revalidateAll && !(old.hashes && intersects(old.hashes, this.pendingChanged))) {
            for (const part of old.parts) merge(part, 1, fileRefs.length)
            fileRefs.push({ ref: f, sessions: old.sessions })
          } else this.remove(f.filePath)
          continue
        }
        entry = got
        read++
        this.store(f.filePath, entry)
      }
      if (entry.skipped) partial = true
      // The merge position of a transcript is its walk index among transcripts (live files are src 0).
      for (const part of entry.parts) merge(part, 1, fileRefs.length)
      fileRefs.push({ ref: f, sessions: entry.sessions })
    }
    for (const [p, e] of [...this.cache]) {
      if (seenPaths.has(p)) continue
      if (!underUnreadable(p)) { this.remove(p); continue }
      // Kept through a transient listing error, unless a live change since means it must be re-read before it is trusted again.
      if (!e.keys && (this.revalidateAll || (e.hashes && intersects(e.hashes, this.pendingChanged)))) { this.remove(p); continue }
      if (!e.keys) for (const part of e.parts) merge(part, 1, 1_000_000 + retained++)
    }
    if (unreadable.size > 0) partial = true
    this.pendingChanged = new Set()
    // Cleared only when this scan re-read every transcript against the live set it ended with: a live entry
    // lost during the scan keeps the flag for the next one.
    this.revalidateAll = this.evictedLiveThisScan
    if (this.overflowThisScan > 0 && !this.warnedCap) {
      this.warnedCap = true
      warn(`timeline: session cache is full (${this.maxCacheEntries} transcripts); each call re-reads the overflow files (${this.overflowThisScan} this call), the rest stay cached`)
    }

    this.stats.filesRead += read
    this.stats.lastFilesRead = read
    this.stats.lastFilesCached = cached
    this.stats.cachedFiles = this.cache.size
    let sessions = 0
    let keys = 0
    let tkeys = 0
    for (const e of this.cache.values()) {
      sessions += e.parts.length
      keys += e.keys?.length ?? 0
      tkeys += e.hashes?.length ?? 0
    }
    this.stats.cachedSessions = sessions
    this.stats.cachedKeys = keys
    this.stats.cachedTranscriptKeys = tkeys

    const ordered = [...aggs.values()].sort((a, b) => posCmp(a.first, b.first))
    return { aggs: ordered, files: fileRefs, live: liveRefs, partial, liveHas, listing: listing.toString() }
  }

  // One streaming pass over one live-capture file into aggregates plus the hashed dedupe keys of
  // its tool events; live events are never deduped themselves. Throws SessionReadError on a failed read.
  private async scanLiveFile(f: EventFile, sig: string): Promise<Entry> {
    const parts = new Map<string, Part>()
    const sessions = new Set<string>()
    const keyList: number[] = []
    let idx = -1
    for await (const e of streamEventFile(f.filePath, { strict: true })) {
      idx++
      this.stats.eventsSeen++
      sessions.add(e.sessionId || '')
      const k = keyOf(e)
      if (k) keyList.push(hashKey(k))
      if (!e.sessionId) continue
      const p = parts.get(e.sessionId)
      if (p) addToPart(p, e, idx); else parts.set(e.sessionId, newPart(e, idx))
    }
    return { sig, sessions: [...sessions], parts: [...parts.values()], keys: sortedUnique(keyList), hashes: null, skipped: false }
  }

  // One streaming pass over one transcript into per-session aggregates; nothing but the aggregates
  // and the hashes of its tool ids outlives the loop. Throws SessionReadError on a failed read.
  private async scanFile(f: TranscriptFile, sig: string, liveHas: (h: number) => boolean): Promise<Entry> {
    const parts = new Map<string, Part>()
    const sessions = new Set<string>()
    const hashList: number[] = []
    let idx = -1
    for await (const e of streamSessionEvents(f.filePath, f.projectDir, { lite: true, strict: true })) {
      idx++
      this.stats.eventsSeen++
      sessions.add(e.sessionId)
      const k = keyOf(e)
      if (k) {
        const h = hashKey(k)
        hashList.push(h)
        if (liveHas(h)) continue
      }
      if (!e.sessionId) continue
      const p = parts.get(e.sessionId)
      if (p) addToPart(p, e, idx); else parts.set(e.sessionId, newPart(e, idx))
    }
    return { sig, sessions: [...sessions], parts: [...parts.values()], keys: null, hashes: sortedUnique(hashList), skipped: false }
  }
}

// ?session=<id> | ?since=<iso> | ?until=<iso> | ?all=1 (or true). With none of session/since/all the window is
// the 24 hours before `until` (or now), so an unqualified request can never mean "all of history".
// since/until must look like ISO 8601 (so `since=1`, which Date.parse reads as a year, is a 400).
const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/i

export function parseTimelineQuery(url: URL, nowMs: number = Date.now()): TimelineQuery | { error: string } {
  const iso = (name: string): string | null | undefined => {
    const raw = url.searchParams.get(name)
    if (raw === null || raw === '') return undefined
    if (!ISO_SHAPE.test(raw)) return null
    const ms = Date.parse(raw)
    return Number.isNaN(ms) ? null : new Date(ms).toISOString()
  }
  const since = iso('since')
  const until = iso('until')
  if (since === null) return { error: 'since must be an ISO 8601 timestamp' }
  if (until === null) return { error: 'until must be an ISO 8601 timestamp' }
  if (since && until && since > until) return { error: 'since must not be after until' }
  const q: TimelineQuery = {}
  const session = url.searchParams.get('session')
  if (session) q.session = session
  if (since) q.since = since
  if (until) q.until = until
  const allRaw = (url.searchParams.get('all') ?? '').toLowerCase()
  const all = allRaw === '1' || allRaw === 'true'
  if (!q.session && !q.since && !all) {
    q.since = new Date((until ? Date.parse(until) : nowMs) - DEFAULT_TIMELINE_WINDOW_MS).toISOString()
  }
  return q
}

export const defaultScanner = new SessionScanner()
