import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { USER_QUERY_CLOSE, USER_QUERY_OPEN } from '../../providers/cursor-markers.js'
import type { Probe } from '../project-root.js'
import type { ProjectRef, SourceSession } from '../types.js'
import { minuteFloor } from '../time.js'
import { MAX_LINE_CHARS, MAX_PROMPT_CHARS, streamLines } from './claude.js'
import { isSkippableFsError, skipEntry } from './claude-list.js'
import { NO_WORKSPACE_REF } from './cursor.js'

// Cursor agent transcripts (`~/.cursor/projects/<dir>/agent-transcripts/`) for
// composers that are NOT in composerHeaders: one point at the file's mtime, and
// a title from the first <user_query> (<= 80 chars, same privacy rule as the
// Claude first-prompt fallback). Content beyond that first user line is never kept.

export const MAX_DECODE_PROBES = 4096
/** A definitive "no such project directory" is remembered this long (the project may be created or restored later). */
export const MISS_TTL_MS = 5 * 60_000
/** A decoded path is trusted this long, then decoded again (the directory may have been moved or deleted since). */
export const FOUND_TTL_MS = 10 * 60_000
const JOINERS = ['-', '.', '_']
/**
 * Prefixes tried for a component that follows an empty token (a doubled dash: `/.config`, `/ name`). The dotted and
 * spaced names come first: the plain one would otherwise shadow them whenever both directories exist.
 */
const LEAD_PREFIXES = ['.', ' ', '']
/** A found path survives this many consecutive failed re-validations (one per FOUND_TTL_MS: about an hour), then is dropped. */
export const MAX_KEEP_RENEWALS = 6
export type DecodeMemo = Map<string, { path: string | null; at: number; /** Consecutive keep-old renewals so far. */ renewals?: number }>
const defaultMemo: DecodeMemo = new Map()

/**
 * `Users-a-b-c` -> `/Users/a/b/c`: Cursor encodes `/` (and dots/underscores) as
 * `-`, which is ambiguous, so DFS over `-`/`.`/`_` joins with an existence probe
 * (<= 4096 probes per name). An empty token (`--`) lets the next component start
 * with a `.` or a space. Only found paths and definitive misses (DFS exhausted, no
 * probe error) are memoized, found paths for FOUND_TTL_MS and misses for MISS_TTL_MS; a cap hit or a probe fs error is
 * "unknown" and is retried next time. Null when no path matches.
 */
export function decodeProjectDir(name: string, probe: Pick<Probe, 'stat'>, memo: DecodeMemo = defaultMemo, now: () => number = Date.now): string | null {
  const hit = memo.get(name)
  if (hit && now() - hit.at < (hit.path !== null ? FOUND_TTL_MS : MISS_TTL_MS)) return hit.path
  const parts: Array<{ text: string; lead: boolean }> = []
  let lead = false
  for (const token of name.split('-')) {
    if (token === '') lead = true
    else {
      parts.push({ text: token, lead })
      lead = false
    }
  }
  let probes = 0
  let unknown = false
  // The old path could not be re-validated only if the probe of it, or of one of its ancestors, failed.
  const old = hit?.path ?? null
  let oldProbeErrored = false
  const isDir = (path: string): boolean => {
    probes++
    try {
      return probe.stat(path) === 'dir'
    } catch (err) {
      if (!isSkippableFsError(err)) throw err
      unknown = true
      if (old !== null && (old === path || old.startsWith(`${path}/`))) oldProbeErrored = true
      return false
    }
  }
  const walk = (dir: string, i: number): string | null => {
    for (let j = i; j < parts.length; j++) {
      for (const joiner of j === i ? ['-'] : JOINERS) {
        for (const prefix of parts[i]!.lead ? LEAD_PREFIXES : ['']) {
          if (probes >= MAX_DECODE_PROBES) {
            unknown = true
            return null
          }
          const path = `${dir}/${prefix}${parts.slice(i, j + 1).map((x) => x.text).join(joiner)}`
          if (!isDir(path)) continue
          const found = j === parts.length - 1 ? path : walk(path, j + 1)
          if (found) return found
        }
      }
    }
    return null
  }
  const result = /^\d+$/.test(name) || parts.length === 0 ? null : walk('', 0)
  if (result === null && unknown && old !== null) {
    // A transient probe error on the old path itself while re-validating it is "unknown", not "gone": keep it and start a
    // new TTL, up to MAX_KEEP_RENEWALS times in a row. A cap hit or an error on some sibling path says nothing about it.
    const renewals = (hit?.renewals ?? 0) + 1
    if (oldProbeErrored && renewals <= MAX_KEEP_RENEWALS) {
      memo.set(name, { path: old, at: now(), renewals })
      return old
    }
    return null
  }
  if (result !== null || !unknown) memo.set(name, { path: result, at: now() })
  return result
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .join('\n')
}

/** Title from the first user line's <user_query>, or null (then the id-based fallback is used). */
async function firstQuery(file: string): Promise<string | null> {
  for await (const line of streamLines(file)) {
    if (line.length > MAX_LINE_CHARS || !line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch (err) {
      if (err instanceof SyntaxError) continue
      throw err
    }
    if (!obj || typeof obj !== 'object' || (obj as { role?: unknown }).role !== 'user') continue
    const msg = (obj as { message?: unknown }).message
    const text = textOf(msg && typeof msg === 'object' ? (msg as { content?: unknown }).content : undefined)
    const open = text.indexOf(USER_QUERY_OPEN)
    if (open < 0) return null
    const close = text.indexOf(USER_QUERY_CLOSE, open)
    const inner = text.slice(open + USER_QUERY_OPEN.length, close < 0 ? undefined : close)
    return inner.replace(/\s+/g, ' ').trim().slice(0, MAX_PROMPT_CHARS) || null
  }
  return null
}

async function listDir(dir: string, onSkip: () => void): Promise<string[]> {
  try {
    return (await readdir(dir)).sort()
  } catch (err) {
    skipEntry(err, onSkip, onSkip)
    return []
  }
}

export interface TranscriptOptions {
  baseDir: string
  sinceMs: number
  /** Composer ids that already have a header; their transcripts are not orphans. */
  knownIds: ReadonlySet<string>
  resolve: (path: string) => ProjectRef
  isExcluded: (path: string) => boolean
  probe: Pick<Probe, 'stat'>
  /** Excluded projects are counted only when the transcript's minute falls in this window. */
  window?: { start: number; end: number }
  memo?: DecodeMemo
  /**
   * True once the request's inline budget is gone: the scan stops (after at least one transcript, so every request makes
   * progress) and reports `stopped`; titles and decoded paths already read stay memoized for the next request.
   */
  shouldStop?: () => boolean
  /** `<file>:<mtimeMs>` -> first <user_query> title, so a file is parsed once per mtime. */
  titleMemo?: Map<string, string | null>
}

const TITLE_MEMO_MAX = 5000

export interface TranscriptResult {
  sessions: SourceSession[]
  excluded: number
  excludedKeys: string[]
  /** Transcripts (inside the window when given) whose project folder could not be decoded. */
  unattributed: number
  /** Directories and files skipped because of a tolerated fs error. */
  skipped: number
  /** The budget ended the scan early: some transcripts were not looked at. */
  stopped: boolean
}

export async function readCursorTranscripts(opts: TranscriptOptions): Promise<TranscriptResult> {
  const sessions: SourceSession[] = []
  const excluded = new Set<string>()
  let unattributed = 0
  let skipped = 0
  const onSkip = () => { skipped++ }
  const titles = opts.titleMemo
  const root = join(opts.baseDir, 'projects')
  let handled = 0
  let stopped = false
  scan: for (const dirName of await listDir(root, onSkip)) {
    const dir = join(root, dirName, 'agent-transcripts')
    for (const name of await listDir(dir, onSkip)) {
      if (handled > 0 && opts.shouldStop?.()) {
        stopped = true
        break scan
      }
      const id = name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name
      if (opts.knownIds.has(id)) continue
      const file = name.endsWith('.jsonl') ? join(dir, name) : join(dir, name, `${name}.jsonl`)
      let mtimeMs: number
      try {
        const st = await lstat(file)
        if (st.isSymbolicLink() || !st.isFile() || st.mtimeMs < opts.sinceMs) continue
        mtimeMs = st.mtimeMs
      } catch (err) {
        skipEntry(err, onSkip, onSkip)
        continue
      }
      handled++
      const decoded = decodeProjectDir(dirName, opts.probe, opts.memo)
      const point = minuteFloor(mtimeMs)
      const inWindow = !opts.window || (point >= opts.window.start && point < opts.window.end)
      const decodedRef = decoded ? opts.resolve(decoded) : null
      if (decoded && decodedRef && (opts.isExcluded(decoded) || opts.isExcluded(decodedRef.path))) {
        if (inWindow) excluded.add(decodedRef.key)
        continue
      }
      if (!decodedRef && inWindow) unattributed++
      const memoKey = `${file}:${mtimeMs}`
      let query: string | null
      if (titles?.has(memoKey)) query = titles.get(memoKey) ?? null
      else {
        query = await firstQuery(file)
        if (titles) {
          if (titles.size >= TITLE_MEMO_MAX) titles.clear()
          titles.set(memoKey, query)
        }
      }
      sessions.push({
        source: 'cursor', sessionId: id, project: decodedRef ?? NO_WORKSPACE_REF,
        title: query ?? `Cursor agent ${id.slice(-8)}`, titleKind: query ? 'first-prompt' : 'fallback', points: [point],
      })
    }
  }
  return { sessions, excluded: excluded.size, excludedKeys: [...excluded], unattributed, skipped, stopped }
}
