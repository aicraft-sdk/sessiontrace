// The tools `sessiontrace mcp` offers. Each one reads the same engine `serve` uses (the session scanner over the
// transcripts and live hook captures, the provider parsers for cost, the SQLite index for search, the anomaly
// detectors), directly and read-only: no server has to be running, and nothing leaves the machine except what the
// agent itself passes on to its model.

import type { Period } from '../commands/_shared.js'
import type { SessionSummary as ScanSummary } from '../timeline/session-scan.js'
import type { TimelineEvent } from '../timeline/types.js'
import type { EventFilter } from '../timeline/index/query.js'
import type { ProjectSummary, SessionSummary as CostSession } from '../types.js'
import type { Anomaly } from '../timeline/anomalies.js'
import { compareSessions, CompareInputError, type SessionStats } from '../timeline/compare-sessions.js'
import { sessionCost as hookStepCost, type SessionCost } from '../timeline/session-cost.js'
import { normalizeQuery, searchSessions, SearchQueryError } from '../timeline/session-search.js'
import { ToolInputError, type ToolDef } from './protocol.js'
import {
  compactEvent, describeScope, inScope, isErrorEvent, parseWhen, resolveScope, round2, round4, snippet,
  TEXT_SNIPPET_CHARS, INPUT_SNIPPET_CHARS, type ProjectScope,
} from './view.js'

export type ToolDeps = {
  /** Every known session (hook captures + Claude transcripts), from the scanner. */
  summaries(): Promise<ScanSummary[]>
  /** One session's events, oldest first. */
  sessionEvents(sessionId: string, signal: AbortSignal): Promise<TimelineEvent[]>
  /** Parsed usage and cost per project for a period, every provider (Cursor may still be loading). */
  costProjects(period: Period): Promise<ProjectSummary[]>
  /** The SQLite timeline index, as `/api/search` reads it. */
  searchIndex(filter: EventFilter): TimelineEvent[]
  /** Tool-error, retry-loop, slow-command, costly-step... detectors over a session's events. */
  anomalies(events: TimelineEvent[], sessionId: string): Anomaly[] | Promise<Anomaly[]>
  /** Per-step cost of a session (transcript calls, else hook token counts). Optional: without it only hook token counts price steps. */
  stepCost?(sessionId: string, events: TimelineEvent[]): Promise<SessionCost>
  /** Why Cursor numbers may be missing right now (loading in the background, or the last parse failure). */
  cursorStatus(): string | undefined
  /** The agent's project (from the client's environment or working directory), or null when unknown. */
  defaultProject: string | null
  now(): number
}

// Estimated costs are marked per call by the parsers (ParsedApiCall.costIsEstimated: Cursor without exact token counts
// or in Auto mode, cursor-agent). Copilot logs output tokens only, so its cost is a lower bound.
const PARTIAL = new Set(['copilot'])
const ESTIMATE_WHY = 'Cursor usage without exact token counts, or in Auto mode (priced as Sonnet)'

const PROJECT_ARG = {
  type: 'string',
  description: 'Project to look at: an absolute path, part of a project name, or "*" for every project. Defaults to the project this agent runs in.',
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function when(args: Record<string, unknown>, key: string, nowMs: number): string | undefined {
  try {
    return parseWhen(str(args, key), nowMs, key)
  } catch (err) {
    throw new ToolInputError((err as Error).message)
  }
}

/** The narrowest period that still covers `sinceIso`, so cost lookups parse no more history than needed. */
export function periodFor(sinceIso: string | undefined, nowMs: number): Period {
  if (!sinceIso) return 'all'
  const now = new Date(nowMs)
  const since = Date.parse(sinceIso)
  if (since >= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) return 'today'
  // 'week' and '30days' start at local midnight 7 / 30 days back (getDateRange); stay inside them.
  if (since >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime()) return 'week'
  if (since >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29).getTime()) return '30days'
  return 'all'
}

function providersOf(s: CostSession): string[] {
  const set = new Set<string>()
  for (const t of s.turns) for (const c of t.assistantCalls) set.add(c.provider)
  return [...set].sort()
}

function costNote(providers: string[], estimatedUSD = 0): string | undefined {
  if (estimatedUSD > 0) return `includes $${round4(estimatedUSD)} estimated: ${ESTIMATE_WHY}`
  if (providers.some((p) => PARTIAL.has(p))) return 'lower bound: Copilot logs output tokens only'
  return undefined
}

function statusOf(s: ScanSummary): 'live' | 'failed' | 'ended' | 'stopped' | 'idle' {
  if (s.isLive) return 'live'
  if (s.lastHookType === 'StopFailure') return 'failed'
  if (s.lastHookType === 'SessionEnd') return 'ended'
  return s.hasStop ? 'stopped' : 'idle'
}

function findCostSession(projects: ProjectSummary[], id: string): { project: ProjectSummary; session: CostSession } | null {
  for (const project of projects) {
    const session = project.sessions.find((s) => s.sessionId === id)
    if (session) return { project, session }
  }
  return null
}

function sessionCost(s: CostSession): Record<string, unknown> {
  const providers = providersOf(s)
  const note = costNote(providers, s.estimatedCostUSD)
  const models = Object.entries(s.modelBreakdown)
    .sort(([, a], [, b]) => b.costUSD - a.costUSD)
    .map(([name, d]) => ({ name, calls: d.calls, costUSD: round4(d.costUSD), ...(d.estimatedCostUSD ? { estimatedUSD: round4(d.estimatedCostUSD) } : {}) }))
  const activities = Object.entries(s.categoryBreakdown)
    .filter(([, d]) => d.turns > 0)
    .sort(([, a], [, b]) => b.costUSD - a.costUSD)
    .map(([category, d]) => ({
      category, turns: d.turns, costUSD: round4(d.costUSD), retries: d.retries,
      ...(d.editTurns > 0 ? { oneShotRate: Math.round((d.oneShotTurns / d.editTurns) * 100) / 100 } : {}),
    }))
  return {
    totalUSD: round4(s.totalCostUSD),
    ...(s.estimatedCostUSD ? { estimatedUSD: round4(s.estimatedCostUSD) } : {}),
    ...(note ? { note } : {}),
    providers,
    apiCalls: s.apiCalls,
    turns: s.turns.length,
    tokens: { input: s.totalInputTokens, output: s.totalOutputTokens, cacheRead: s.totalCacheReadTokens, cacheWrite: s.totalCacheWriteTokens },
    models,
    activities,
  }
}

type Row = {
  sessionId: string
  project: string
  status: string
  firstTs: string
  lastTs: string
  lastEvent?: string
  events?: number
  costUSD?: number
  costNote?: string
  providers?: string[]
  apiCalls?: number
  model?: string
}

async function listSessions(deps: ToolDeps, args: Record<string, unknown>): Promise<unknown> {
  const now = deps.now()
  const scope = resolveScope(str(args, 'project'), deps.defaultProject)
  const since = when(args, 'since', now) ?? new Date(now - 7 * 86_400_000).toISOString()
  const limit = typeof args['limit'] === 'number' ? args['limit'] : 20
  const status = str(args, 'status')

  const rows = new Map<string, Row>()
  for (const s of await deps.summaries()) {
    if (s.lastTs < since || !inScope(scope, s.cwd)) continue
    rows.set(s.sessionId, {
      sessionId: s.sessionId, project: s.cwd, status: statusOf(s), firstTs: s.firstTs, lastTs: s.lastTs,
      lastEvent: s.lastHookType, events: s.eventCount,
    })
  }
  // Join cost, and add sessions only the provider parsers know (Codex, Cursor chats without hooks...).
  for (const p of await deps.costProjects(periodFor(since, now))) {
    for (const s of p.sessions) {
      if (s.lastTimestamp < since) continue
      const row = rows.get(s.sessionId)
      if (!row && !inScope(scope, p.projectPath, p.project)) continue
      const providers = providersOf(s)
      const note = costNote(providers, s.estimatedCostUSD)
      const model = Object.entries(s.modelBreakdown).sort(([, a], [, b]) => b.costUSD - a.costUSD)[0]?.[0]
      const extra = { costUSD: round4(s.totalCostUSD), ...(s.estimatedCostUSD ? { estimatedUSD: round4(s.estimatedCostUSD) } : {}), providers, apiCalls: s.apiCalls, ...(note ? { costNote: note } : {}), ...(model ? { model } : {}) }
      if (row) Object.assign(row, extra)
      else rows.set(s.sessionId, { sessionId: s.sessionId, project: p.projectPath || p.project, status: 'unknown', firstTs: s.firstTimestamp, lastTs: s.lastTimestamp, ...extra })
    }
  }
  let list = [...rows.values()]
  if (status) list = list.filter((r) => r.status === status)
  list.sort((a, b) => (a.lastTs < b.lastTs ? 1 : a.lastTs > b.lastTs ? -1 : 0))
  const cursor = deps.cursorStatus()
  return {
    scope: describeScope(scope),
    since,
    total: list.length,
    sessions: list.slice(0, limit),
    ...(list.length > limit ? { more: `${list.length - limit} more; raise limit or narrow since` } : {}),
    ...(cursor ? { cursor } : {}),
    statusKey: 'live = working now; failed = last turn ended on an API error; ended = session closed; stopped = finished a turn; idle = no recent activity and no stop seen; unknown = no hook or transcript events, cost data only',
  }
}

/** Picks the session a request means: the given id, or the newest live (else newest) session in scope. */
async function pickSession(deps: ToolDeps, args: Record<string, unknown>): Promise<{ id: string; summary?: ScanSummary; scope: ProjectScope }> {
  const scope = resolveScope(str(args, 'project'), deps.defaultProject)
  const all = await deps.summaries()
  const id = str(args, 'session_id')
  if (id) return { id, summary: all.find((s) => s.sessionId === id), scope }
  const candidates = all.filter((s) => inScope(scope, s.cwd)).sort((a, b) => (a.lastTs < b.lastTs ? 1 : -1))
  const pick = candidates.find((s) => s.isLive) ?? candidates[0]
  if (!pick) throw new ToolInputError(`No sessions found for ${describeScope(scope)}. Pass session_id, or project: "*" to look everywhere (list_sessions shows ids).`)
  return { id: pick.sessionId, summary: pick, scope }
}

async function getSession(deps: ToolDeps, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const { id, summary } = await pickSession(deps, args)
  const events = await deps.sessionEvents(id, signal)
  const lastTs = summary?.lastTs ?? events.at(-1)?.ts
  const costHit = findCostSession(await deps.costProjects(periodFor(summary?.firstTs ?? events[0]?.ts, deps.now())), id)
  if (events.length === 0 && !costHit && !summary) {
    throw new ToolInputError(`Session ${id} not found. list_sessions shows the sessions sessiontrace knows about.`)
  }

  const tools = new Map<string, { calls: number; errors: number }>()
  const recentErrors: unknown[] = []
  const apiErrors: unknown[] = []
  const notifications: unknown[] = []
  let prompts = 0, compactions = 0, subagents = 0, toolCalls = 0, errors = 0
  let end: { event: string; ts: string; reason?: string; detail?: string } | undefined
  for (const e of events) {
    switch (e.hookType) {
      case 'UserPromptSubmit': prompts++; break
      case 'PreCompact': compactions++; break
      case 'SubagentStart': subagents++; break
      case 'StopFailure': apiErrors.push({ ts: e.ts, reason: e.reason, detail: snippet(e.detail, TEXT_SNIPPET_CHARS) }); break
      case 'Notification': notifications.push({ ts: e.ts, reason: e.reason, detail: snippet(e.detail, INPUT_SNIPPET_CHARS) }); break
      case 'PostToolUse': {
        toolCalls++
        const name = e.toolName ?? 'unknown'
        const t = tools.get(name) ?? { calls: 0, errors: 0 }
        t.calls++
        if (isErrorEvent(e)) {
          t.errors++
          errors++
          recentErrors.push({ ts: e.ts, tool: name, input: snippet(e.toolInput, INPUT_SNIPPET_CHARS), output: snippet(e.toolOutput, TEXT_SNIPPET_CHARS) })
        }
        tools.set(name, t)
        break
      }
    }
    if (e.hookType === 'Stop' || e.hookType === 'StopFailure' || e.hookType === 'SessionEnd') {
      end = { event: e.hookType, ts: e.ts, ...(e.reason ? { reason: e.reason } : {}), ...(e.detail ? { detail: snippet(e.detail, TEXT_SNIPPET_CHARS) } : {}) }
    }
  }
  const anomalies = await deps.anomalies(events, id)
  const anomalyCounts: Record<string, number> = {}
  for (const a of anomalies) anomalyCounts[a.type] = (anomalyCounts[a.type] ?? 0) + 1

  return {
    sessionId: id,
    project: summary?.cwd ?? events.find((e) => e.cwd)?.cwd ?? costHit?.project.projectPath,
    status: summary ? statusOf(summary) : 'unknown',
    firstTs: summary?.firstTs ?? events[0]?.ts ?? costHit?.session.firstTimestamp,
    lastTs: lastTs ?? costHit?.session.lastTimestamp,
    ...(end ? { lastTurnEnd: end } : {}),
    counts: { events: events.length, prompts, toolCalls, toolErrors: errors, apiErrors: apiErrors.length, compactions, subagents },
    tools: [...tools.entries()].sort(([, a], [, b]) => b.calls - a.calls).slice(0, 15).map(([name, t]) => ({ name, ...t })),
    recentToolErrors: recentErrors.slice(-5),
    apiErrors: apiErrors.slice(-5),
    notifications: notifications.slice(-5),
    anomalies: { counts: anomalyCounts, items: anomalies.slice(0, 10).map(({ type, severity, message, hint }) => ({ type, severity, message: snippet(message, TEXT_SNIPPET_CHARS), hint })) },
    cost: costHit ? sessionCost(costHit.session) : null,
    ...(costHit ? {} : { costMissing: 'No parsed usage for this session yet (the provider has not written it, or it is older than the history kept).' }),
    ...(events.length === 0 ? { eventsMissing: 'No hook or transcript events: run `sessiontrace init-hooks` for this agent to capture them.' } : {}),
  }
}

async function sessionTimeline(deps: ToolDeps, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const now = deps.now()
  const { id } = await pickSession(deps, args)
  const since = when(args, 'since', now)
  const until = when(args, 'until', now)
  const tools = Array.isArray(args['tools']) ? new Set(args['tools'] as string[]) : null
  const errorsOnly = args['errors_only'] === true
  const includeText = args['include_text'] === true
  const order = str(args, 'order') ?? 'newest'
  const limit = typeof args['limit'] === 'number' ? args['limit'] : 50
  const offset = typeof args['offset'] === 'number' ? args['offset'] : 0

  const matched = (await deps.sessionEvents(id, signal)).filter((e) =>
    (!since || e.ts >= since) && (!until || e.ts <= until) &&
    (!tools || (e.toolName !== undefined && tools.has(e.toolName))) &&
    (!errorsOnly || isErrorEvent(e) || e.hookType === 'StopFailure'))
  const ordered = order === 'oldest' ? matched : [...matched].reverse()
  const page = ordered.slice(offset, offset + limit)
  return {
    sessionId: id,
    order,
    total: matched.length,
    offset,
    events: page.map((e) => compactEvent(e, { includeText })),
    ...(offset + page.length < matched.length ? { next: { offset: offset + page.length } } : {}),
  }
}

function searchEvents(deps: ToolDeps, args: Record<string, unknown>): unknown {
  const now = deps.now()
  const scope = resolveScope(str(args, 'project'), deps.defaultProject)
  const limit = typeof args['limit'] === 'number' ? args['limit'] : 30
  const sessionId = str(args, 'session_id')
  const filter: EventFilter = {
    order: 'desc',
    // Over-fetch when a project filter applies after the query (the index has no project column filter).
    limit: scope.kind === 'all' ? limit : Math.min(limit * 10, 2000),
  }
  const q = str(args, 'query')
  if (q) filter.search = q
  if (Array.isArray(args['tools']) && (args['tools'] as string[]).length) filter.tools = args['tools'] as string[]
  if (args['errors_only'] === true) filter.errorsOnly = true
  const since = when(args, 'since', now)
  if (since) filter.since = since
  if (sessionId) filter.sessions = [sessionId]
  let found: TimelineEvent[]
  try {
    found = deps.searchIndex(filter)
  } catch (err) {
    throw new Error(`the search index could not be read (${(err as Error).message}); \`sessiontrace reindex\` rebuilds it`)
  }
  const hits = (sessionId ? found : found.filter((e) => inScope(scope, e.cwd))).slice(0, limit)
  return {
    scope: sessionId ? `session ${sessionId}` : describeScope(scope),
    count: hits.length,
    events: hits.map((e) => compactEvent(e, { withSession: true, includeText: args['include_text'] === true })),
    ...(hits.length === 0 ? { note: 'Search reads the index that hooks feed. If you expected matches, check that hooks are installed (`sessiontrace init-hooks`) or rebuild it from transcripts with `sessiontrace reindex`.' } : {}),
  }
}

async function searchSessionsTool(deps: ToolDeps, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const now = deps.now()
  const scope = resolveScope(str(args, 'project'), deps.defaultProject)
  const includeText = args['include_text'] === true
  const limit = typeof args['limit'] === 'number' ? args['limit'] : 20
  const provider = str(args, 'provider') ?? 'all'
  if (provider !== 'all' && provider !== 'claude' && provider !== 'cursor') throw new ToolInputError('provider must be all, claude or cursor')
  try {
    normalizeQuery(str(args, 'query'))
  } catch (err) {
    if (err instanceof SearchQueryError) throw new ToolInputError(err.message)
    throw err
  }
  const since = when(args, 'since', now)
  const until = when(args, 'until', now)
  const tools = Array.isArray(args['tools']) ? (args['tools'] as string[]) : undefined
  const result = await searchSessions(deps, {
    query: str(args, 'query')!,
    provider,
    scope,
    maxResults: limit,
    errorsOnly: args['errors_only'] === true,
    signal,
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(tools?.length ? { tools } : {}),
  })
  return {
    scope: describeScope(scope),
    query: result.query,
    sessionsSearched: result.scanned,
    sessionsInRange: result.candidates,
    ...(result.truncated ? { note: 'Stopped before every session was read; narrow with since, project or provider to search the rest.' } : {}),
    sessions: result.sessions.map((s) => ({
      sessionId: s.sessionId, provider: s.provider, project: s.cwd || s.projectId, lastTs: s.lastTs, matches: s.matches,
      hits: s.hits.map((h) => ({ ts: h.ts, kind: h.kind, ...(h.tool ? { tool: h.tool } : {}), ...(includeText ? { text: h.text } : {}) })),
    })),
  }
}

function compactStats(s: SessionStats): Record<string, unknown> {
  const tools = Object.entries(s.tools).sort(([, x], [, y]) => y.calls - x.calls).slice(0, 12)
  return {
    sessionId: s.sessionId, provider: s.provider, project: s.project, firstTs: s.firstTs, lastTs: s.lastTs, durationMin: round2(s.durationMs / 60_000),
    prompts: s.prompts, toolCalls: s.toolCalls, toolErrors: s.errors, compactions: s.compactions, subagents: s.subagents, apiErrors: s.apiErrors,
    costUSD: s.costUSD, ...(s.costSource === 'hooks' ? { costNote: 'estimated from hook token counts' } : {}), tokensIn: s.tokensIn, tokensOut: s.tokensOut,
    topTools: tools.map(([name, t]) => ({ name, calls: t.calls, errors: t.errors })), anomalies: s.anomalies,
  }
}

async function compareSessionsTool(deps: ToolDeps, args: Record<string, unknown>): Promise<unknown> {
  const a = str(args, 'session_a'), b = str(args, 'session_b')
  if (!a || !b) throw new ToolInputError('session_a and session_b are required (list_sessions or search_sessions show ids).')
  try {
    const r = await compareSessions({
      events: (id) => deps.sessionEvents(id, new AbortController().signal),
      cost: (id, events) => deps.stepCost ? deps.stepCost(id, events) : hookStepCost(id, events, { findTranscripts: async () => [], loadCalls: async () => [] }),
    }, a, b)
    return { a: compactStats(r.a), b: compactStats(r.b), steps: r.steps, sequence: r.sequence.map((row) => ({ a: row.a, b: row.b })) }
  } catch (err) {
    if (err instanceof CompareInputError) throw new ToolInputError(err.message)
    throw err
  }
}

async function costSummary(deps: ToolDeps, args: Record<string, unknown>): Promise<unknown> {
  const period = (str(args, 'period') ?? 'today') as Period
  const scope = resolveScope(str(args, 'project'), deps.defaultProject)
  const projects = (await deps.costProjects(period)).filter((p) => inScope(scope, p.projectPath, p.project))
  let total = 0, calls = 0, sessions = 0, estimated = 0
  const byProvider = new Map<string, { costUSD: number; estimatedUSD: number; calls: number }>()
  const byModel = new Map<string, { costUSD: number; calls: number }>()
  const byDay = new Map<string, number>()
  for (const p of projects) {
    total += p.totalCostUSD
    calls += p.totalApiCalls
    sessions += p.sessions.length
    for (const s of p.sessions) {
      for (const t of s.turns) {
        for (const c of t.assistantCalls) {
          const pv = byProvider.get(c.provider) ?? { costUSD: 0, estimatedUSD: 0, calls: 0 }
          pv.costUSD += c.costUSD; pv.calls++
          if (c.costIsEstimated) { pv.estimatedUSD += c.costUSD; estimated += c.costUSD }
          byProvider.set(c.provider, pv)
          const m = byModel.get(c.model) ?? { costUSD: 0, calls: 0 }
          m.costUSD += c.costUSD; m.calls++
          byModel.set(c.model, m)
          const day = c.timestamp.slice(0, 10)
          byDay.set(day, (byDay.get(day) ?? 0) + c.costUSD)
        }
      }
    }
  }
  const providers = [...byProvider.keys()].sort()
  const note = costNote(providers, estimated)
  const cursor = deps.cursorStatus()
  const top = <T extends { costUSD: number }>(m: Map<string, T>, n: number) =>
    [...m.entries()].sort(([, a], [, b]) => b.costUSD - a.costUSD).slice(0, n).map(([name, v]) => ({ name, ...v, costUSD: round4(v.costUSD) }))
  return {
    period,
    scope: describeScope(scope),
    totalUSD: round2(total),
    ...(estimated > 0 ? { estimatedUSD: round2(estimated) } : {}),
    sessions,
    apiCalls: calls,
    ...(note ? { note } : {}),
    byProvider: [...byProvider.entries()].map(([name, v]) => ({
      name, costUSD: round4(v.costUSD), calls: v.calls,
      ...(v.estimatedUSD > 0 ? { estimatedUSD: round4(v.estimatedUSD) } : {}), ...(PARTIAL.has(name) ? { lowerBound: true } : {}),
    })),
    byModel: top(byModel, 8),
    byProject: projects.map((p) => ({ name: p.project, path: p.projectPath, costUSD: round4(p.totalCostUSD), sessions: p.sessions.length }))
      .sort((a, b) => b.costUSD - a.costUSD).slice(0, 10),
    byDay: [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, c]) => ({ date, costUSD: round2(c) })),
    ...(cursor ? { cursor } : {}),
    currency: 'USD, API list prices (a subscription plan bills differently)',
  }
}

export function buildTools(deps: ToolDeps): ToolDef[] {
  const sessionArg = { type: 'string', description: 'Session id (from list_sessions). Defaults to the live, else most recent, session in the project.' }
  const sinceArg = { type: 'string', description: 'ISO 8601 timestamp, or a window like 30m, 6h, 7d.' }
  const limit = (dflt: number, max: number) => ({ type: 'integer', minimum: 1, maximum: max, description: `Maximum results (default ${dflt}).` })
  return [
    {
      name: 'list_sessions',
      title: 'List agent sessions',
      description: 'Recent Claude Code, Cursor and other agent sessions with their status (live, stopped, failed...), times and cost. Newest first. Use it to find session ids.',
      inputSchema: {
        type: 'object',
        properties: {
          project: PROJECT_ARG,
          since: { ...sinceArg, description: 'Only sessions active since then (default 7d). ISO 8601 or a window like 6h, 7d, 30d.' },
          status: { type: 'string', enum: ['live', 'stopped', 'failed', 'ended', 'idle', 'unknown'] },
          limit: limit(20, 200),
        },
      },
      handler: (args) => listSessions(deps, args),
    },
    {
      name: 'get_session',
      title: 'Explain a session',
      description: 'What a session did and why it stopped: tool use and failures, API errors (rate limits, overload), compactions, subagents, detected problems (retry loops, slow commands, huge outputs) and cost by model and activity. Without session_id it picks the current session.',
      inputSchema: { type: 'object', properties: { session_id: sessionArg, project: PROJECT_ARG } },
      handler: (args, ctx) => getSession(deps, args, ctx.signal),
    },
    {
      name: 'session_timeline',
      title: 'Session timeline',
      description: 'A page of a session\'s events (prompts, tool calls, stops, errors), newest first by default. Tool input is a short scrubbed snippet; set include_text for tool output and prompt snippets.',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: sessionArg,
          project: PROJECT_ARG,
          since: sinceArg,
          until: sinceArg,
          tools: { type: 'array', items: { type: 'string' }, description: 'Only these tools, e.g. ["Bash","Edit"].' },
          errors_only: { type: 'boolean', description: 'Only failed tool calls and API errors.' },
          include_text: { type: 'boolean', description: 'Add scrubbed snippets of tool output and prompts (default false).' },
          order: { type: 'string', enum: ['newest', 'oldest'] },
          offset: { type: 'integer', minimum: 0 },
          limit: limit(50, 200),
        },
      },
      handler: (args, ctx) => sessionTimeline(deps, args, ctx.signal),
    },
    {
      name: 'search_events',
      title: 'Search across sessions',
      description: 'Find tool calls and prompts across sessions by text in their input, output or prompt, by tool, or failed calls only. Newest first. Reads the index that sessiontrace hooks feed.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to find in tool input, tool output or prompts (case-insensitive substring).' },
          tools: { type: 'array', items: { type: 'string' } },
          errors_only: { type: 'boolean' },
          since: sinceArg,
          session_id: { type: 'string' },
          project: PROJECT_ARG,
          include_text: { type: 'boolean', description: 'Add scrubbed snippets of tool output and prompts (default false).' },
          limit: limit(30, 200),
        },
      },
      handler: async (args) => searchEvents(deps, args),
    },
    {
      name: 'search_sessions',
      title: 'Search sessions by text',
      description: 'Find which sessions mention some text (a file, an error message, a command) in their prompts, tool calls or tool output. Reads the session transcripts directly, so it needs no hooks and covers Claude Code and Cursor. Newest sessions first; each session lists its match count and the first few hits. Use include_text for scrubbed snippets.',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Text to find (case-insensitive substring, at least 2 characters).' },
          project: PROJECT_ARG,
          provider: { type: 'string', enum: ['all', 'claude', 'cursor'] },
          tools: { type: 'array', items: { type: 'string' } },
          errors_only: { type: 'boolean' },
          since: sinceArg,
          until: sinceArg,
          include_text: { type: 'boolean', description: 'Add scrubbed snippets around each match (default false).' },
          limit: limit(20, 100),
        },
      },
      handler: (args, ctx) => searchSessionsTool(deps, args, ctx.signal),
    },
    {
      name: 'compare_sessions',
      title: 'Compare two sessions',
      description: 'Put two sessions side by side: cost, tokens, duration, tool mix, tool errors, anomalies, and where their tool-call sequences diverge (steps only one of them made). Use it to see why one run of a task went better than another.',
      inputSchema: {
        type: 'object',
        required: ['session_a', 'session_b'],
        properties: { session_a: { type: 'string' }, session_b: { type: 'string' } },
      },
      handler: (args) => compareSessionsTool(deps, args),
    },
    {
      name: 'cost_summary',
      title: 'Cost summary',
      description: 'What agent sessions cost over a period, by provider, model, project and day, in USD at API prices. estimatedUSD is the part that is an estimate (Cursor usage without exact counts or in Auto mode).',
      inputSchema: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: ['today', 'week', '30days', 'month', 'all'], description: 'Default today.' },
          project: PROJECT_ARG,
        },
      },
      handler: (args) => costSummary(deps, args),
    },
  ]
}
