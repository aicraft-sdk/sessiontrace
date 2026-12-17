// Cross-session search: finds text in prompts, tool calls (name, input, output) and failed calls across every session
// the scanner knows (Claude transcripts and hook captures, Cursor included), newest sessions first. It reads through the
// scanner, not the SQLite index, so it works with or without hooks and is always current.
//
// Everything it returns has passed the work log's secret scrubber BEFORE matching, so a query can never confirm a
// secret and a snippet never shows one. The scan is bounded: a session cap, a result cap and a time budget; when one
// stops it, `truncated` says so.

import { cleanText } from '../worklog/scrub.js'
import { inScope, type ProjectScope } from '../mcp/view.js'
import type { SessionSummary } from './session-scan.js'
import type { TimelineEvent } from './types.js'

export const SEARCH_MIN_QUERY = 2
export const SEARCH_MAX_QUERY = 200
const SNIPPET_CHARS = 200
const CONTEXT_BEFORE = 60

export type SearchHitKind = 'prompt' | 'tool' | 'input' | 'output' | 'error'

export type SearchHit = { ts: string; kind: SearchHitKind; tool?: string; text: string }

export type SessionHit = {
  sessionId: string
  provider: 'claude' | 'cursor'
  projectId: string
  cwd: string
  firstTs: string
  lastTs: string
  /** Events in the session that matched. */
  matches: number
  /** The first few matches, in time order. */
  hits: SearchHit[]
}

export type SessionSearchOptions = {
  query: string
  since?: string
  until?: string
  provider?: 'all' | 'claude' | 'cursor'
  scope?: ProjectScope
  tools?: string[]
  errorsOnly?: boolean
  /** Sessions whose events are read at most (newest first). */
  maxSessions?: number
  /** Sessions returned at most. */
  maxResults?: number
  hitsPerSession?: number
  timeBudgetMs?: number
  signal?: AbortSignal
}

export type SessionSearchDeps = {
  summaries(): Promise<SessionSummary[]>
  sessionEvents(sessionId: string, signal: AbortSignal): Promise<TimelineEvent[]>
  now?(): number
}

export type SessionSearchResult = {
  query: string
  sessions: SessionHit[]
  /** Sessions in range and scope. */
  candidates: number
  /** Sessions actually read. */
  scanned: number
  /** True when the session cap, result cap or time budget stopped the search before every candidate was read. */
  truncated: boolean
}

export class SearchQueryError extends Error {}

export function providerOf(sessionId: string): 'claude' | 'cursor' {
  return sessionId.startsWith('cursor-') ? 'cursor' : 'claude'
}

export function normalizeQuery(raw: string | undefined): string {
  const q = (raw ?? '').trim()
  if (q.length < SEARCH_MIN_QUERY) throw new SearchQueryError(`query needs at least ${SEARCH_MIN_QUERY} characters`)
  if (q.length > SEARCH_MAX_QUERY) throw new SearchQueryError(`query is longer than ${SEARCH_MAX_QUERY} characters`)
  return q
}

/** A window of the scrubbed text around the first match. */
function around(text: string, at: number): string {
  const start = Math.max(0, at - CONTEXT_BEFORE)
  const end = Math.min(text.length, start + SNIPPET_CHARS)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

/** The hit for one event, or null. Fields are scrubbed first, then searched. */
export function matchEvent(e: TimelineEvent, needle: string, opts: Pick<SessionSearchOptions, 'tools' | 'errorsOnly'>): SearchHit | null {
  if (opts.errorsOnly && !(e.isError === true || e.hookType === 'StopFailure')) return null
  if (opts.tools && opts.tools.length > 0 && !(e.toolName && opts.tools.includes(e.toolName))) return null
  const fields: Array<[SearchHitKind, string | undefined]> = [
    ['prompt', e.prompt],
    ['tool', e.toolName],
    ['input', e.toolInput],
    ['output', e.toolOutput],
  ]
  for (const [kind, raw] of fields) {
    if (!raw) continue
    const text = cleanText(raw)
    const at = text.toLowerCase().indexOf(needle)
    if (at < 0) continue
    const hit: SearchHit = {
      ts: e.ts,
      kind: kind === 'output' && e.isError ? 'error' : kind,
      text: around(text, at),
    }
    if (e.toolName) hit.tool = e.toolName
    return hit
  }
  return null
}

export async function searchSessions(deps: SessionSearchDeps, opts: SessionSearchOptions): Promise<SessionSearchResult> {
  const query = normalizeQuery(opts.query)
  const needle = query.toLowerCase()
  const now = deps.now ?? Date.now
  const started = now()
  const maxSessions = opts.maxSessions ?? 300
  const maxResults = opts.maxResults ?? 100
  const perSession = opts.hitsPerSession ?? 3
  const budget = opts.timeBudgetMs ?? 8000
  const provider = opts.provider ?? 'all'
  const scope = opts.scope ?? { kind: 'all' as const }
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  if (opts.signal?.aborted) controller.abort()
  opts.signal?.addEventListener('abort', onAbort)

  try {
    const candidates = (await deps.summaries())
      .filter((s) => (provider === 'all' || providerOf(s.sessionId) === provider)
        && (!opts.since || s.lastTs >= opts.since)
        && (!opts.until || s.firstTs <= opts.until)
        && inScope(scope, s.cwd, s.projectId))
      .sort((a, b) => (a.lastTs < b.lastTs ? 1 : a.lastTs > b.lastTs ? -1 : 0))

    const sessions: SessionHit[] = []
    let scanned = 0
    let truncated = false
    for (const c of candidates) {
      if (controller.signal.aborted) throw new Error('search aborted')
      if (scanned >= maxSessions || now() - started > budget || sessions.length >= maxResults) { truncated = true; break }
      scanned++
      let events: TimelineEvent[]
      try {
        events = await deps.sessionEvents(c.sessionId, controller.signal)
      } catch (err) {
        if (controller.signal.aborted) throw err
        continue // one unreadable session does not fail the search
      }
      let matches = 0
      const hits: SearchHit[] = []
      for (const e of events) {
        if (opts.since && e.ts < opts.since) continue
        if (opts.until && e.ts > opts.until) continue
        const hit = matchEvent(e, needle, opts)
        if (!hit) continue
        matches++
        if (hits.length < perSession) hits.push(hit)
      }
      if (matches > 0) {
        sessions.push({
          sessionId: c.sessionId, provider: providerOf(c.sessionId), projectId: c.projectId, cwd: c.cwd,
          firstTs: c.firstTs, lastTs: c.lastTs, matches, hits,
        })
      }
    }
    return { query, sessions, candidates: candidates.length, scanned, truncated }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
  }
}
