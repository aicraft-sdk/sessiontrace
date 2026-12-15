// Per-step cost for one session, from the same transcript calls and pricing the Token Tracker uses.
//
// Claude Code's hooks carry no token usage, so the old per-step cost (hook tokens out of the SQLite index) was empty for
// every Claude session. The transcript has the exact usage of every model call and the tool_use blocks that call
// issued: each tool step is charged the call that issued it (split evenly when one call issues several tools), and a
// call that issued no tool (a final answer) lands in the 'session-root' bucket. The steps then add up to the session
// total the tracker shows.
import { readdir } from 'fs/promises'
import { join } from 'path'
import { readSessionLines } from '../fs-utils.js'
import { groupIntoTurns } from '../parser/claude.js'
import { claude } from '../providers/claude.js'
import { FALLBACK_PRICING } from '../models.js'
import { attributeCosts, type NodeCostMap } from './cost-attribution.js'
import { queryEvents } from './index/query.js'
import type { AssistantMessageContent, JournalEntry } from '../types.js'
import type { TimelineEvent } from './types.js'

export const SESSION_ROOT = 'session-root'

export type CallCost = {
  toolUseIds: string[]
  costUSD: number
  tokensIn: number
  tokensOut: number
  cacheRead: number
  cacheWrite: number
  model: string
}

export type SessionCost = {
  costMap: NodeCostMap
  // Where the cost came from: the transcript's model calls (exact, same as the tracker), hook token counts (Cursor),
  // or nowhere.
  source: 'transcript' | 'hooks' | 'none'
  totalUSD: number
}

const SAFE_ID = /^[a-zA-Z0-9_-]{1,128}$/

/** `<id>.jsonl` and `<id>/subagents/*.jsonl` in every Claude project directory (CLI and desktop). */
export async function findSessionTranscripts(sessionId: string): Promise<string[]> {
  if (!SAFE_ID.test(sessionId)) return []
  const files: string[] = []
  for (const source of await claude.discoverSessions()) {
    const names = await readdir(source.path).catch(() => [] as string[])
    if (names.includes(`${sessionId}.jsonl`)) files.push(join(source.path, `${sessionId}.jsonl`))
    if (names.includes(sessionId)) {
      const subDir = join(source.path, sessionId, 'subagents')
      const subs = await readdir(subDir).catch(() => [] as string[])
      for (const s of subs.sort()) if (s.endsWith('.jsonl')) files.push(join(subDir, s))
    }
  }
  return files
}

/**
 * The session's model calls, priced by the tracker's parser (one call per message id, streamed lines merged), each with
 * the tool_use ids it issued. Message ids are deduplicated within the session only: a resumed session's copied
 * messages count here, while the tracker charges them to whichever session it read first.
 */
export async function loadSessionCalls(files: string[]): Promise<CallCost[]> {
  const seen = new Set<string>()
  const out: CallCost[] = []
  for (const file of files) {
    const entries: JournalEntry[] = []
    const toolIdsByMsg = new Map<string, string[]>()
    for await (const line of readSessionLines(file)) {
      let entry: JournalEntry
      try { entry = JSON.parse(line) as JournalEntry } catch { continue }
      if (!entry || typeof entry !== 'object') continue
      entries.push(entry)
      if (entry.type !== 'assistant') continue
      const msg = entry.message as AssistantMessageContent | undefined
      if (!msg?.id || !Array.isArray(msg.content)) continue
      for (const b of msg.content) {
        if (b.type !== 'tool_use' || typeof (b as { id?: unknown }).id !== 'string') continue
        const ids = toolIdsByMsg.get(msg.id) ?? []
        const id = (b as { id: string }).id
        if (!ids.includes(id)) ids.push(id)
        toolIdsByMsg.set(msg.id, ids)
      }
    }
    for (const turn of groupIntoTurns(entries, seen)) {
      for (const call of turn.assistantCalls) {
        out.push({
          toolUseIds: toolIdsByMsg.get(call.deduplicationKey) ?? [],
          costUSD: call.costUSD,
          tokensIn: call.usage.inputTokens,
          tokensOut: call.usage.outputTokens,
          cacheRead: call.usage.cacheReadInputTokens,
          cacheWrite: call.usage.cacheCreationInputTokens,
          model: call.model,
        })
      }
    }
  }
  return out
}

/** Charge each call to the tool steps it issued, split evenly; calls that issued none go to 'session-root'. */
export function attributeCallCosts(calls: CallCost[]): NodeCostMap {
  const map: NodeCostMap = new Map()
  const add = (id: string, c: CallCost, share: number): void => {
    const e = map.get(id) ?? { toolUseId: id, costUSD: 0, tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, model: c.model }
    e.costUSD += c.costUSD * share
    e.tokensIn += c.tokensIn * share
    e.tokensOut += c.tokensOut * share
    e.cacheRead += c.cacheRead * share
    e.cacheWrite += c.cacheWrite * share
    if (!e.model) e.model = c.model
    map.set(id, e)
  }
  for (const c of calls) {
    if (c.toolUseIds.length === 0) add(SESSION_ROOT, c, 1)
    else for (const id of c.toolUseIds) add(id, c, 1 / c.toolUseIds.length)
  }
  return map
}

export type SessionCostDeps = {
  findTranscripts: (sessionId: string) => Promise<string[]>
  loadCalls: (files: string[]) => Promise<CallCost[]>
}

const defaultCostDeps: SessionCostDeps = { findTranscripts: findSessionTranscripts, loadCalls: loadSessionCalls }

/** Per-step cost: the transcript's calls when the session has a transcript, else the hook token counts in `events`. */
export async function sessionCost(sessionId: string, events: TimelineEvent[], deps: SessionCostDeps = defaultCostDeps): Promise<SessionCost> {
  const files = await deps.findTranscripts(sessionId)
  const calls = files.length > 0 ? await deps.loadCalls(files) : []
  if (calls.length > 0) {
    const costMap = attributeCallCosts(calls)
    return { costMap, source: 'transcript', totalUSD: calls.reduce((s, c) => s + c.costUSD, 0) }
  }
  const costMap = attributeCosts(events, FALLBACK_PRICING)
  let totalUSD = 0
  for (const e of costMap.values()) totalUSD += e.costUSD
  return { costMap, source: totalUSD > 0 ? 'hooks' : 'none', totalUSD }
}

export type EventSource = (sessionId: string) => Promise<TimelineEvent[]>

/**
 * The session's events as the timeline shows them (transcripts plus live hook captures, always current), or the SQLite
 * index when the scanner has none, such as a hooks-only session whose capture files were cleaned up.
 */
export async function sessionEventsFrom(
  scanner: { timeline: (q: { session: string }) => Promise<TimelineEvent[]> },
  sessionId: string,
): Promise<TimelineEvent[]> {
  let events: TimelineEvent[] = []
  try { events = await scanner.timeline({ session: sessionId }) } catch { events = [] }
  if (events.length > 0) return events
  return queryEvents({ sessions: [sessionId], limit: 10000 })
}
