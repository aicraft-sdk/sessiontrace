// Side-by-side comparison of two sessions: what each cost, how long it ran, which tools it used, what went wrong, and
// where the tool sequences diverge. Everything is derived from the same inputs the timeline uses (scanner events, the
// transcript's step costs, the anomaly detectors), so the numbers match the other views. Pure given its deps.
import { detectAnomalies, type Anomaly } from './anomalies.js'
import { diffSessions } from './diff.js'
import { sessionCost, sessionEventsFrom, type SessionCost } from './session-cost.js'
import { providerOf } from './session-search.js'
import { isErrorEvent } from '../mcp/view.js'
import type { TimelineEvent } from './types.js'

/** Sequences longer than this are summarised without a step diff (the alignment is quadratic). */
export const COMPARE_MAX_STEPS = 1500
const SEQUENCE_ROWS = 40

export type ToolUse = { calls: number; errors: number }

export type SessionStats = {
  sessionId: string
  provider: 'claude' | 'cursor'
  project: string
  firstTs: string
  lastTs: string
  durationMs: number
  prompts: number
  toolCalls: number
  errors: number
  compactions: number
  subagents: number
  apiErrors: number
  costUSD: number
  /** Where the cost came from; 'hooks' (Cursor) is an estimate. */
  costSource: SessionCost['source']
  tokensIn: number
  tokensOut: number
  tools: Record<string, ToolUse>
  anomalies: Record<string, number>
}

export type SequenceRow = { a: string | null; b: string | null; same: boolean }

export type SessionComparison = {
  a: SessionStats
  b: SessionStats
  /** Tool-call alignment: how many steps both sessions share, and the steps only one of them made. */
  steps: { shared: number; onlyA: number; onlyB: number; skipped?: string }
  /** The first rows of the aligned tool sequence, for a quick look at where the runs part ways. */
  sequence: SequenceRow[]
}

export class CompareInputError extends Error {}

function toolSteps(events: TimelineEvent[]): TimelineEvent[] {
  const post = events.filter((e) => e.hookType === 'PostToolUse' && e.toolName)
  return post.length > 0 ? post : events.filter((e) => e.hookType === 'PreToolUse' && e.toolName)
}

export function sessionStats(sessionId: string, events: TimelineEvent[], cost: SessionCost, anomalies: Anomaly[]): SessionStats {
  const tools: Record<string, ToolUse> = {}
  let prompts = 0, toolCalls = 0, errors = 0, compactions = 0, subagents = 0, apiErrors = 0
  for (const e of events) {
    if (e.hookType === 'UserPromptSubmit') prompts++
    else if (e.hookType === 'PreCompact') compactions++
    else if (e.hookType === 'SubagentStart') subagents++
    else if (e.hookType === 'StopFailure') apiErrors++
  }
  for (const e of toolSteps(events)) {
    toolCalls++
    const t = (tools[e.toolName!] ??= { calls: 0, errors: 0 })
    t.calls++
    if (isErrorEvent(e)) { t.errors++; errors++ }
  }
  let tokensIn = 0, tokensOut = 0
  for (const n of cost.costMap.values()) { tokensIn += n.tokensIn; tokensOut += n.tokensOut }
  const byType: Record<string, number> = {}
  for (const a of anomalies) byType[a.type] = (byType[a.type] ?? 0) + 1
  const sorted = events.map((e) => e.ts).filter(Boolean).sort()
  const firstTs = sorted[0] ?? ''
  const lastTs = sorted.at(-1) ?? ''
  const span = Date.parse(lastTs) - Date.parse(firstTs)
  return {
    sessionId, provider: providerOf(sessionId), project: events.find((e) => e.cwd)?.cwd ?? '',
    firstTs, lastTs, durationMs: Number.isFinite(span) && span > 0 ? span : 0,
    prompts, toolCalls, errors, compactions, subagents, apiErrors,
    costUSD: Math.round(cost.totalUSD * 10_000) / 10_000, costSource: cost.source, tokensIn, tokensOut, tools, anomalies: byType,
  }
}

export function compareSequences(a: TimelineEvent[], b: TimelineEvent[]): Pick<SessionComparison, 'steps' | 'sequence'> {
  const sa = toolSteps(a), sb = toolSteps(b)
  if (sa.length > COMPARE_MAX_STEPS || sb.length > COMPARE_MAX_STEPS) {
    return { steps: { shared: 0, onlyA: sa.length, onlyB: sb.length, skipped: `Sessions with more than ${COMPARE_MAX_STEPS} tool calls are compared by totals only.` }, sequence: [] }
  }
  const d = diffSessions(sa, sb)
  const sharedA = new Set(d.both.map(([x]) => x))
  const sharedB = new Set(d.both.map(([, y]) => y))
  // Walk both lists in order, pairing shared steps and listing the steps only one side made between them.
  const rows: SequenceRow[] = []
  let i = 0, j = 0
  while (i < sa.length || j < sb.length) {
    if (i < sa.length && !sharedA.has(sa[i]!)) { rows.push({ a: sa[i]!.toolName!, b: null, same: false }); i++; continue }
    if (j < sb.length && !sharedB.has(sb[j]!)) { rows.push({ a: null, b: sb[j]!.toolName!, same: false }); j++; continue }
    if (i < sa.length && j < sb.length) { rows.push({ a: sa[i]!.toolName!, b: sb[j]!.toolName!, same: true }); i++; j++ } else break
  }
  return { steps: { shared: d.both.length, onlyA: d.onlyA.length, onlyB: d.onlyB.length }, sequence: rows.slice(0, SEQUENCE_ROWS) }
}

export type CompareDeps = {
  events(sessionId: string): Promise<TimelineEvent[]>
  cost(sessionId: string, events: TimelineEvent[]): Promise<SessionCost>
}

export async function compareSessions(deps: CompareDeps, idA: string, idB: string): Promise<SessionComparison> {
  if (idA === idB) throw new CompareInputError('Pick two different sessions to compare.')
  const load = async (id: string): Promise<{ events: TimelineEvent[]; stats: SessionStats }> => {
    const events = await deps.events(id)
    if (events.length === 0) throw new CompareInputError(`Session ${id} has no recorded events.`)
    const cost = await deps.cost(id, events)
    const priced = new Map([...cost.costMap.entries()].map(([k, v]) => [k, { costUSD: v.costUSD }]))
    return { events, stats: sessionStats(id, events, cost, detectAnomalies(events, priced)) }
  }
  const [a, b] = await Promise.all([load(idA), load(idB)])
  return { a: a.stats, b: b.stats, ...compareSequences(a.events, b.events) }
}

/** The real deps: the scanner's events and the transcript's step costs. */
export function scannerCompareDeps(scanner: Parameters<typeof sessionEventsFrom>[0]): CompareDeps {
  return { events: (id) => sessionEventsFrom(scanner, id), cost: (id, events) => sessionCost(id, events) }
}
