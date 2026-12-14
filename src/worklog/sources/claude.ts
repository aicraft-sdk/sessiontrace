import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import type { ProjectRef, SourceSession } from '../types.js'
import { minuteFloor } from '../time.js'
import { listClaudeFiles, skipEntry, type ClaudeFileRef, type DirFailure, type Listed } from './claude-list.js'

export { claudeProjectsStatus, isSkippableFsError, listClaudeFiles, resetFailureLogForTest } from './claude-list.js'
export type { ClaudeFileRef, DirFailure, Listed } from './claude-list.js'

// Passive Claude Code source (Decision 10). Reads ~/.claude/projects/**/*.jsonl
// keeping only timestamp, cwd, sessionId, isSidechain, type, aiTitle and (as a
// fallback title only) the first 80 chars of the first real user prompt.
// Deliberately does NOT use fs-utils.readSessionLines: that skips files over
// 128 MB and one real transcript is larger than that.

export const MAX_LINE_CHARS = 1_000_000
export const MAX_PROMPT_CHARS = 80

export interface FileSummary {
  sessionId?: string
  isSidechain: boolean
  /** Activity points per cwd; the key is '' when the file never carries a cwd. */
  cwdPoints: Map<string, number[]>
  aiTitle?: string
  firstPrompt?: string
  skippedLongLines: number
  /** Lines that were not a JSON object, plus cwd values containing a NUL byte. */
  malformedLines: number
  /** 1 when the file could not be opened (permission denied); such a summary is never cached. */
  unreadable: number
  /** 1 when the file hit a broken-path or other errno failure (ELOOP, ENAMETOOLONG, EIO...); never cached. */
  broken: number
}

/** Streams a file line by line. No size cap; refuses symlinks. */
export async function* streamLines(file: string, onDenied?: () => void, onBroken?: () => void): AsyncGenerator<string> {
  try {
    const st = await lstat(file)
    if (st.isSymbolicLink() || !st.isFile()) return
  } catch (err) {
    skipEntry(err, onDenied, onBroken)
    return
  }
  const stream = createReadStream(file, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) yield line
  } catch (err) {
    skipEntry(err, onDenied, onBroken)
  } finally {
    stream.destroy()
  }
}

function realPromptText(content: unknown): string | undefined {
  const texts: string[] = []
  if (typeof content === 'string') texts.push(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
        const t = (block as { text?: unknown }).text
        if (typeof t === 'string') texts.push(t)
      }
    }
  }
  for (const raw of texts) {
    const t = raw.trim()
    if (!t || t.startsWith('<')) continue
    return t.replace(/\s+/g, ' ').slice(0, MAX_PROMPT_CHARS)
  }
  return undefined
}

export async function readClaudeFile(file: string): Promise<FileSummary> {
  const out: FileSummary = { isSidechain: false, cwdPoints: new Map(), skippedLongLines: 0, malformedLines: 0, unreadable: 0, broken: 0 }
  let curCwd = ''
  for await (const line of streamLines(file, () => { out.unreadable = 1 }, () => { out.broken = 1 })) {
    if (line.length > MAX_LINE_CHARS) { out.skippedLongLines++; continue }
    if (!line.trim()) continue
    let obj: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { out.malformedLines++; continue }
      obj = parsed as Record<string, unknown>
    } catch (err) {
      if (err instanceof SyntaxError) { out.malformedLines++; continue }
      throw err
    }
    const sidechain = obj['isSidechain'] === true
    if (sidechain) out.isSidechain = true
    if (typeof obj['sessionId'] === 'string' && !out.sessionId) out.sessionId = obj['sessionId']
    if (obj['type'] === 'ai-title' && typeof obj['aiTitle'] === 'string' && !sidechain && obj['aiTitle'].trim()) {
      out.aiTitle = obj['aiTitle'].trim()
    }
    // isMeta lines (injected caveats) and compact summaries are not something the user typed.
    const synthetic = obj['isMeta'] === true || obj['isCompactSummary'] === true
    if (obj['type'] === 'user' && !sidechain && !synthetic && out.firstPrompt === undefined) {
      const msg = obj['message']
      const text = realPromptText(msg && typeof msg === 'object' ? (msg as { content?: unknown }).content : undefined)
      if (text) out.firstPrompt = text
    }
    if (typeof obj['cwd'] === 'string' && obj['cwd']) {
      // A NUL byte can never be part of a real path and makes fs calls throw: reject the value.
      if (obj['cwd'].includes('\0')) out.malformedLines++
      else curCwd = obj['cwd']
    }
    const ts = typeof obj['timestamp'] === 'string' ? Date.parse(obj['timestamp']) : NaN
    if (Number.isNaN(ts)) continue
    const arr = out.cwdPoints.get(curCwd) ?? []
    const minute = minuteFloor(ts)
    // Transcripts are mostly time-ordered, so dropping repeats of the previous
    // minute keeps the array small on 100 MB files; a final Set dedupes the rest.
    if (arr[arr.length - 1] !== minute) arr.push(minute)
    out.cwdPoints.set(curCwd, arr)
  }
  for (const [cwd, arr] of out.cwdPoints) out.cwdPoints.set(cwd, [...new Set(arr)].sort((a, b) => a - b))
  return out
}

/** `-fx-proj-a` -> `/fx/proj-a` (lossy: dashes in real names are ambiguous). */
export function decodeDirName(dirName: string): string {
  return dirName.replace(/-/g, '/')
}

export interface SummaryInput { ref: ClaudeFileRef; summary: FileSummary }

export function toSourceSessions(
  inputs: SummaryInput[],
  resolve: (path: string) => ProjectRef,
  isExcluded: (path: string) => boolean,
  window?: { start: number; end: number },
): { sessions: SourceSession[]; excluded: number; excludedKeys: string[] } {
  const groups = new Map<string, { project: ProjectRef; sessionId: string; points: Set<number>; aiTitle?: string; firstPrompt?: string }>()
  const excluded = new Set<string>()
  for (const { ref, summary } of inputs) {
    for (const [cwd, pts] of summary.cwdPoints) {
      const path = cwd || decodeDirName(ref.dirName)
      const project = resolve(path)
      if (isExcluded(path) || isExcluded(project.path)) {
        // Only an excluded project that was active in the requested window is reported.
        if (!window || pts.some((p) => p >= window.start && p < window.end)) excluded.add(project.key)
        continue
      }
      const gk = `${ref.sessionId}\u0000${project.key}`
      let g = groups.get(gk)
      if (!g) {
        g = { project, sessionId: ref.sessionId, points: new Set() }
        groups.set(gk, g)
      }
      for (const p of pts) g.points.add(p)
      // Subagent files add time only; titles come from the parent session file.
      if (!ref.subagent) {
        if (summary.aiTitle) g.aiTitle = summary.aiTitle
        if (summary.firstPrompt && !g.firstPrompt) g.firstPrompt = summary.firstPrompt
      }
    }
  }
  const sessions: SourceSession[] = []
  for (const g of groups.values()) {
    const points = [...g.points].sort((a, b) => a - b)
    if (g.aiTitle) sessions.push({ source: 'claude', sessionId: g.sessionId, project: g.project, title: g.aiTitle, titleKind: 'ai-title', points })
    else if (g.firstPrompt) sessions.push({ source: 'claude', sessionId: g.sessionId, project: g.project, title: g.firstPrompt, titleKind: 'first-prompt', points })
    else sessions.push({ source: 'claude', sessionId: g.sessionId, project: g.project, title: `Claude session ${g.sessionId.slice(-8)}`, titleKind: 'fallback', points })
  }
  return { sessions, excluded: excluded.size, excludedKeys: [...excluded] }
}

export const LIST_TTL_MS = 5000

/** Directory listings kept per process (one per distinct window start; the least recently used goes first). */
export const MAX_CACHED_LISTS = 8

/**
 * In-memory per-process cache: file summaries keyed by `path:size:mtimeMs`
 * (an unchanged file is never re-read) and directory listings re-statted at
 * most every LIST_TTL_MS per `sinceMs`. Both are bounded: listings by MAX_CACHED_LISTS, summaries by
 * pruneSummaries() (superseded versions and vanished files go after every fresh listing).
 */
export interface ClaudeCache {
  summaries: Map<string, FileSummary>
  lists: Map<number, { at: number; value: Listed }>
}

export function createClaudeCache(): ClaudeCache {
  return { summaries: new Map(), lists: new Map() }
}

/**
 * The cached listing for `sinceMs`, listing the directory again when it is older than LIST_TTL_MS or was taken before
 * `minListedAt` (a caller that knows the sources changed since then). Prunes superseded summaries after a fresh listing.
 * `listedAt` is when the listing STARTED: data it shows is at least that new.
 */
export async function listClaudeFilesCached(
  cache: ClaudeCache, projectsDir: string, sinceMs: number, now: () => number, minListedAt = Number.NEGATIVE_INFINITY,
): Promise<Listed & { listedAt: number }> {
  const hit = cache.lists.get(sinceMs)
  if (hit && now() - hit.at < LIST_TTL_MS && hit.at >= minListedAt) {
    cache.lists.delete(sinceMs) // re-inserted below: Map order is the recency order
    cache.lists.set(sinceMs, hit)
    return { ...hit.value, listedAt: hit.at }
  }
  const at = now()
  const value = await listClaudeFiles(projectsDir, sinceMs)
  cache.lists.delete(sinceMs)
  cache.lists.set(sinceMs, { at, value })
  while (cache.lists.size > MAX_CACHED_LISTS) cache.lists.delete(cache.lists.keys().next().value as number)
  if (value.found && value.unreadable === 0 && value.broken === 0) pruneSummaries(cache, value.files, sinceMs)
  return { ...value, listedAt: at }
}

/**
 * Drops summaries that a complete listing from `sinceMs` proves obsolete: another version of a listed path, or a version that
 * should have been listed (its mtime is inside the listing) but was not (the file was deleted or moved).
 * Files older than `sinceMs` are not in the listing and are left alone.
 */
function pruneSummaries(cache: ClaudeCache, listed: ClaudeFileRef[], sinceMs: number): void {
  const current = new Map(listed.map((f) => [f.file, `${f.file}:${f.size}:${f.mtimeMs}`]))
  for (const key of [...cache.summaries.keys()]) {
    const mtimeAt = key.lastIndexOf(':')
    const sizeAt = key.lastIndexOf(':', mtimeAt - 1)
    const file = key.slice(0, sizeAt)
    const keep = current.get(file)
    if (keep !== undefined ? keep !== key : Number(key.slice(mtimeAt + 1)) >= sinceMs) cache.summaries.delete(key)
  }
}

/** Unreadable files modified up to this long after the requested day still count towards that day's notes. */
export const UNREADABLE_LOOKAHEAD_MS = 24 * 60 * 60_000

export interface ClaudeReadOptions {
  projectsDir: string
  sinceMs: number
  /**
   * End (exclusive) of the requested day. When set, excluded-project and
   * data-note counts only include files that have points in [sinceMs, untilMs)
   * (or unreadable files modified before untilMs + UNREADABLE_LOOKAHEAD_MS).
   */
  untilMs?: number
  resolve: (path: string) => ProjectRef
  isExcluded: (path: string) => boolean
  cache?: ClaudeCache
  now?: () => number
  /** Do not use a cached directory listing taken before this time (epoch ms). */
  minListedAt?: number
  /**
   * Reads one transcript (default: readClaudeFile). The service wraps it to persist summaries in the index.
   * null = out of the inline time budget: the file is left for the background pass and counted in `deferred`.
   */
  read?: (ref: ClaudeFileRef) => Promise<FileSummary | null>
}

export interface ClaudeReadResult {
  /** When the directory listing behind this result started (cached listings keep their own time). */
  listedAt: number
  found: boolean
  reason?: DirFailure
  sessions: SourceSession[]
  excluded: number
  /** Distinct keys of the excluded projects behind `excluded` (so sources can be merged without double counting). */
  excludedKeys: string[]
  /** Listed transcripts not read because the inline time budget ran out (their data is missing from `sessions`). */
  deferred: number
  skippedLongLines: number
  /** cf:shortcut: summed over every listed file (mtime >= day start), including files of later days. */
  malformedLines: number
  /** Directories and files skipped because of permissions. */
  unreadable: number
  /** Directories and files skipped for a broken path or another errno failure. */
  broken: number
}

/** Whether a file's diagnostics belong to the requested window (see ClaudeReadOptions.untilMs). */
function contributes(summary: FileSummary, ref: ClaudeFileRef, window: { start: number; end: number }): boolean {
  // An unreadable or broken file may have been written during the day and only noticed
  // later: keep the 24 h lookahead for those.
  if (summary.unreadable || summary.broken) return ref.mtimeMs >= window.start && ref.mtimeMs < window.end + UNREADABLE_LOOKAHEAD_MS
  // A file with no timestamped line at all (all malformed, over-long or cwd-less) has no points
  // to place on a day, and its content was fully read: its mtime must fall inside the day.
  if (summary.cwdPoints.size === 0) return ref.mtimeMs >= window.start && ref.mtimeMs < window.end
  for (const pts of summary.cwdPoints.values()) {
    if (pts.some((p) => p >= window.start && p < window.end)) return true
  }
  return false
}

export async function readClaudeSessions(opts: ClaudeReadOptions): Promise<ClaudeReadResult> {
  const now = opts.now ?? Date.now
  const cache = opts.cache
  const listedAt = now()
  const listed: Listed & { listedAt?: number } = cache
    ? await listClaudeFilesCached(cache, opts.projectsDir, opts.sinceMs, now, opts.minListedAt)
    : await listClaudeFiles(opts.projectsDir, opts.sinceMs)
  const window = opts.untilMs === undefined ? undefined : { start: opts.sinceMs, end: opts.untilMs }
  const inputs: SummaryInput[] = []
  let skippedLongLines = 0
  let malformedLines = 0
  let unreadable = listed.unreadable
  let broken = listed.broken
  let deferred = 0
  for (const ref of listed.files) {
    const key = `${ref.file}:${ref.size}:${ref.mtimeMs}`
    let summary = cache?.summaries.get(key)
    if (!summary) {
      const read = await (opts.read ?? ((r: ClaudeFileRef) => readClaudeFile(r.file)))(ref)
      if (read === null) {
        deferred++
        continue
      }
      summary = read
      // An unreadable file is retried on the next read once permissions change.
      if (!summary.unreadable && !summary.broken) cache?.summaries.set(key, summary)
    }
    if (!window || contributes(summary, ref, window)) {
      skippedLongLines += summary.skippedLongLines
      malformedLines += summary.malformedLines
      unreadable += summary.unreadable
      broken += summary.broken
    }
    inputs.push({ ref, summary })
  }
  const { sessions, excluded, excludedKeys } = toSourceSessions(inputs, opts.resolve, opts.isExcluded, window)
  return { listedAt: listed.listedAt ?? listedAt, found: listed.found, ...(listed.reason ? { reason: listed.reason } : {}), sessions, excluded, excludedKeys, deferred, skippedLongLines, malformedLines, unreadable, broken }
}
