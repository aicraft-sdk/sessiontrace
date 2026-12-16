// Session debugger: one session's model calls, context growth, stop reasons, API errors and retries, compactions and
// subagent lanes, for `GET /api/debug.json?session=<id>`.
//
// Two sources, merged: the Claude Code transcript (`~/.claude/projects/<project>/<session>.jsonl` plus its
// `<session>/subagents/` tree), which holds every model call with its usage and stop reason, the API errors Claude
// Code wrote into the conversation and the compaction boundaries; and the hook events of the timeline store, which
// add what a transcript does not have (StopFailure, notifications, session end, Cursor sessions, which have no
// transcript here). Everything is read on request and bounded: a transcript is streamed line by line, long text is cut.
import { readdir, lstat } from 'fs/promises'
import { basename, join } from 'path'
import { readSessionLines } from '../fs-utils.js'
import { usableHome } from '../paths.js'
import type { TimelineEvent } from './types.js'

const MAX_TEXT = 300
const MAX_CALLS = 5000
const MAX_ISSUES = 1000
// Claude Code's default context window; a session whose context grew past it ran with the 1M window.
const DEFAULT_WINDOW = 200_000
const LARGE_WINDOW = 1_000_000

export type DebugCall = {
  ts: string
  lane: string
  model: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  // Tokens the model read on this call: input + cache read + cache write. The context size at that call.
  context: number
  stopReason: string | null
  tools: string[]
}

export type DebugIssueKind = 'api_error' | 'retry' | 'stop_failure' | 'tool_error' | 'max_tokens' | 'notification' | 'session_end'

export type DebugIssue = {
  ts: string
  lane: string
  kind: DebugIssueKind
  // Short machine label: error type, HTTP status, tool name, notification type, end reason.
  label: string
  message: string
  attempt?: number
  maxRetries?: number
  retryInMs?: number
}

export type DebugCompaction = { ts: string; lane: string; trigger: string; preTokens: number | null; source: 'transcript' | 'hook' }

export type DebugLane = {
  id: string
  label: string
  firstTs: string
  lastTs: string
  calls: number
  outputTokens: number
  peakContext: number
  errors: number
  status: string | null
}

export type SessionDebug = {
  session: string
  provider: 'claude' | 'cursor'
  hasTranscript: boolean
  truncated: boolean
  window: number
  calls: DebugCall[]
  issues: DebugIssue[]
  compactions: DebugCompaction[]
  lanes: DebugLane[]
  stopReasons: Record<string, number>
  summary: {
    calls: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    peakContext: number
    apiErrors: number
    retries: number
    stopFailures: number
    toolErrors: number
    compactions: number
    subagents: number
    notifications: number
    endReason: string | null
  }
}

// Where Claude Code keeps transcripts: $CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects. Null without a home.
function projectsDir(): string | null {
  const override = process.env['CLAUDE_CONFIG_DIR']
  if (override) return join(override, 'projects')
  const home = usableHome()
  return home ? join(home, '.claude', 'projects') : null
}

function cut(s: string, max = MAX_TEXT): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max) + '…'
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

type Files = { main: string | null; subagents: string[] }

// The session's main transcript and its subagent transcripts. Session ids are validated by the caller
// (^[A-Za-z0-9_-]{1,128}$), so the name cannot leave the projects folder. Symlinks are refused like everywhere else.
export async function findSessionFiles(sessionId: string, root: string | null = projectsDir()): Promise<Files> {
  const out: Files = { main: null, subagents: [] }
  if (!root) return out
  let dirs: string[]
  try { dirs = await readdir(root) } catch { return out }
  for (const dir of dirs) {
    const file = join(root, dir, `${sessionId}.jsonl`)
    try {
      const st = await lstat(file)
      if (!st.isFile()) continue
    } catch { continue }
    out.main = file
    await collectSubagents(join(root, dir, sessionId, 'subagents'), out.subagents, 0)
    break
  }
  return out
}

async function collectSubagents(dir: string, into: string[], depth: number): Promise<void> {
  if (depth > 4 || into.length >= 500) return
  let names: string[]
  try { names = await readdir(dir) } catch { return }
  for (const name of names.sort()) {
    const full = join(dir, name)
    let st: Awaited<ReturnType<typeof lstat>>
    try { st = await lstat(full) } catch { continue }
    if (st.isSymbolicLink()) continue
    if (st.isFile() && name.endsWith('.jsonl')) into.push(full)
    else if (st.isDirectory()) await collectSubagents(full, into, depth + 1)
  }
}

type Acc = {
  calls: DebugCall[]
  issues: DebugIssue[]
  compactions: DebugCompaction[]
  truncated: boolean
  // tool_use id -> subagent type, and agent id -> subagent type (from the Agent/Task result), for lane labels.
  spawnTypes: Map<string, string>
  agentTypes: Map<string, string>
  toolNames: Map<string, string>
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const b of content) {
    if (b && typeof b === 'object') {
      const t = (b as { text?: unknown }).text
      if (typeof t === 'string') parts.push(t)
      else if (typeof (b as { content?: unknown }).content === 'string') parts.push((b as { content: string }).content)
    }
  }
  return parts.join(' ')
}

function pushIssue(acc: Acc, issue: DebugIssue): void {
  if (acc.issues.length >= MAX_ISSUES) { acc.truncated = true; return }
  acc.issues.push(issue)
}

// The error text of an api_error system entry: Claude Code has stored it as `error` (an object or a string), with the
// HTTP status and the API's own error object nested inside, and sometimes as `cause`.
function retryMessage(e: Record<string, unknown>): { label: string; message: string } {
  const err = e['error']
  let status: string | undefined
  let message: string | undefined
  if (typeof err === 'string') message = err
  else if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>
    if (typeof o['status'] === 'number') status = String(o['status'])
    const inner = o['error'] && typeof o['error'] === 'object' ? (o['error'] as Record<string, unknown>) : undefined
    const innerErr = inner && inner['error'] && typeof inner['error'] === 'object' ? (inner['error'] as Record<string, unknown>) : inner
    message = str(innerErr?.['message']) ?? str(o['message'])
    status ??= str(innerErr?.['type'])
  }
  const cause = e['cause']
  if (!message && cause && typeof cause === 'object') message = str((cause as Record<string, unknown>)['message']) ?? str((cause as Record<string, unknown>)['code'])
  message ??= str(e['content']) ?? 'API request failed'
  return { label: status ?? 'error', message: cut(message) }
}

async function readTranscript(file: string, lane: string, acc: Acc): Promise<void> {
  // One model call is written as several assistant entries (one per content block) sharing message.id; the last one
  // carries the final usage and stop reason.
  const byMessage = new Map<string, DebugCall>()
  for await (const line of readSessionLines(file)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let e: Record<string, unknown>
    try { e = JSON.parse(trimmed) as Record<string, unknown> } catch { continue }
    const ts = str(e['timestamp'])
    if (!ts) continue
    const type = e['type']
    if (type === 'system') {
      const subtype = e['subtype']
      if (subtype === 'compact_boundary') {
        const meta = (e['compactMetadata'] ?? e['compact_metadata']) as Record<string, unknown> | undefined
        acc.compactions.push({
          ts, lane, source: 'transcript',
          trigger: str(meta?.['trigger']) ?? 'unknown',
          preTokens: num(meta?.['preTokens'] ?? meta?.['pre_tokens']) || null,
        })
      } else if (subtype === 'api_error' || typeof e['retryAttempt'] === 'number') {
        const { label, message } = retryMessage(e)
        const issue: DebugIssue = { ts, lane, kind: 'retry', label, message }
        if (typeof e['retryAttempt'] === 'number') issue.attempt = e['retryAttempt']
        if (typeof e['maxRetries'] === 'number') issue.maxRetries = e['maxRetries']
        if (typeof e['retryInMs'] === 'number') issue.retryInMs = Math.round(e['retryInMs'])
        pushIssue(acc, issue)
      }
      continue
    }
    const message = e['message'] as Record<string, unknown> | undefined
    if (!message || typeof message !== 'object') continue
    if (type === 'assistant') {
      if (e['isApiErrorMessage'] === true) {
        // Claude Code's own "API Error: …" message: the request failed after its retries, nothing was billed.
        pushIssue(acc, { ts, lane, kind: 'api_error', label: str(e['error']) ?? 'api_error', message: cut(textOf(message['content']) || 'API error') })
        continue
      }
      const usage = message['usage'] as Record<string, unknown> | undefined
      const id = str(message['id']) ?? `${ts}#${byMessage.size}`
      let call = byMessage.get(id)
      if (!call) {
        if (acc.calls.length >= MAX_CALLS) { acc.truncated = true; continue }
        call = { ts, lane, model: str(message['model']) ?? '', input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0, stopReason: null, tools: [] }
        byMessage.set(id, call)
        acc.calls.push(call)
      }
      if (usage) {
        call.input = num(usage['input_tokens'])
        call.cacheRead = num(usage['cache_read_input_tokens'])
        call.cacheWrite = num(usage['cache_creation_input_tokens'])
        call.output = Math.max(call.output, num(usage['output_tokens']))
        call.context = call.input + call.cacheRead + call.cacheWrite
      }
      const stop = str(message['stop_reason'])
      if (stop) call.stopReason = stop
      if (Array.isArray(message['content'])) {
        for (const b of message['content'] as Array<Record<string, unknown>>) {
          if (b?.['type'] !== 'tool_use') continue
          const name = str(b['name']) ?? '?'
          if (call.tools.length < 20) call.tools.push(name)
          const toolId = str(b['id'])
          if (toolId) acc.toolNames.set(toolId, name)
          const input = b['input'] as Record<string, unknown> | undefined
          const sub = str(input?.['subagent_type'])
          if (toolId && sub && (name === 'Agent' || name === 'Task')) acc.spawnTypes.set(toolId, sub)
        }
      }
      continue
    }
    if (type === 'user' && Array.isArray(message['content'])) {
      const result = e['toolUseResult'] as Record<string, unknown> | undefined
      for (const b of message['content'] as Array<Record<string, unknown>>) {
        if (b?.['type'] !== 'tool_result') continue
        const toolId = str(b['tool_use_id'])
        const agentId = str(result?.['agentId'])
        if (toolId && agentId && acc.spawnTypes.has(toolId)) acc.agentTypes.set(agentId, acc.spawnTypes.get(toolId)!)
        if (b['is_error'] === true) {
          const tool = (toolId && acc.toolNames.get(toolId)) || 'tool'
          pushIssue(acc, { ts, lane, kind: 'tool_error', label: tool, message: cut(textOf(b['content']) || 'tool call failed') })
        }
      }
    }
  }
}

function laneOfFile(file: string): string {
  const name = basename(file, '.jsonl')
  return name.startsWith('agent-') ? name.slice(6) : name
}

function newLane(id: string, label: string, ts: string): DebugLane {
  return { id, label, firstTs: ts, lastTs: ts, calls: 0, outputTokens: 0, peakContext: 0, errors: 0, status: null }
}

function touch(lane: DebugLane, ts: string): void {
  if (ts && (!lane.firstTs || ts < lane.firstTs)) lane.firstTs = ts
  if (ts && ts > lane.lastTs) lane.lastTs = ts
}

const ERROR_KINDS: ReadonlySet<DebugIssueKind> = new Set(['api_error', 'retry', 'stop_failure', 'tool_error', 'max_tokens'])

/**
 * Build the debugger view of one session. `events` are the session's timeline events (hooks merged with the
 * transcript); only the hook-only kinds are taken from them.
 */
export async function buildSessionDebug(
  sessionId: string,
  events: readonly TimelineEvent[],
  deps: { projectsRoot?: string } = {},
): Promise<SessionDebug> {
  const provider = sessionId.startsWith('cursor-') ? 'cursor' : 'claude'
  const acc: Acc = { calls: [], issues: [], compactions: [], truncated: false, spawnTypes: new Map(), agentTypes: new Map(), toolNames: new Map() }
  const files: Files = provider === 'claude' ? await findSessionFiles(sessionId, deps.projectsRoot) : { main: null, subagents: [] }
  if (files.main) await readTranscript(files.main, 'main', acc)
  for (const file of files.subagents) await readTranscript(file, laneOfFile(file), acc)

  // Hook events: what transcripts do not record, and everything for a session without a transcript.
  const hookAgentTypes = new Map<string, string>()
  const laneStatus = new Map<string, string>()
  let endReason: string | null = null
  const hookCompactions: DebugCompaction[] = []
  for (const ev of events) {
    const lane = ev.agentId ?? 'main'
    if ((ev.hookType === 'SubagentStart' || ev.hookType === 'SubagentStop') && ev.agentId && ev.agentType) hookAgentTypes.set(ev.agentId, ev.agentType)
    switch (ev.hookType) {
      case 'StopFailure':
        pushIssue(acc, { ts: ev.ts, lane, kind: 'stop_failure', label: ev.reason ?? 'error', message: cut(ev.detail ?? 'the turn ended on an error') })
        break
      case 'Stop':
        if (ev.reason && ev.reason !== 'completed') laneStatus.set(lane, ev.reason)
        break
      case 'Notification':
        pushIssue(acc, { ts: ev.ts, lane, kind: 'notification', label: ev.reason ?? 'notification', message: cut(ev.detail ?? '') })
        break
      case 'SessionEnd':
        endReason = ev.reason ?? 'ended'
        pushIssue(acc, { ts: ev.ts, lane, kind: 'session_end', label: endReason, message: cut(ev.detail ?? '') })
        break
      case 'PreCompact':
        hookCompactions.push({ ts: ev.ts, lane, trigger: ev.reason ?? 'unknown', preTokens: ev.context?.tokens ?? null, source: 'hook' })
        break
      case 'SubagentStop':
        // Cursor's subagentStop carries no agent id: it becomes its own lane, keyed by time.
        if (!ev.agentId) {
          const id = `cursor-subagent-${ev.ts}`
          hookAgentTypes.set(id, ev.agentType ?? 'subagent')
          laneStatus.set(id, ev.reason ?? 'completed')
          if (ev.isError) pushIssue(acc, { ts: ev.ts, lane: id, kind: 'tool_error', label: ev.agentType ?? 'subagent', message: cut(ev.detail ?? 'subagent failed') })
        } else if (ev.reason) laneStatus.set(ev.agentId, ev.reason)
        break
      case 'PostToolUse':
        // A transcript already lists its failed tool calls; a session without one (Cursor) gets them from the hooks.
        if (!files.main && ev.isError) pushIssue(acc, { ts: ev.ts, lane, kind: 'tool_error', label: ev.toolName ?? 'tool', message: cut(ev.toolOutput ?? ev.reason ?? 'tool call failed') })
        break
      default:
        break
    }
  }
  // The transcript's boundaries are the compactions that happened; the hook's PreCompact adds only the context size
  // (Cursor) and stands in when there is no transcript.
  if (acc.compactions.length === 0) acc.compactions.push(...hookCompactions)

  for (const call of acc.calls) {
    if (call.stopReason === 'max_tokens') pushIssue(acc, { ts: call.ts, lane: call.lane, kind: 'max_tokens', label: 'max_tokens', message: `the reply hit the output limit (${call.output} tokens)` })
  }

  acc.calls.sort((a, b) => a.ts.localeCompare(b.ts))
  acc.issues.sort((a, b) => a.ts.localeCompare(b.ts))
  acc.compactions.sort((a, b) => a.ts.localeCompare(b.ts))

  // Lanes: the main agent first, then each subagent in the order it started.
  const lanes = new Map<string, DebugLane>()
  const laneFor = (id: string, ts: string): DebugLane => {
    let l = lanes.get(id)
    if (!l) {
      const label = id === 'main' ? 'main agent' : (hookAgentTypes.get(id) ?? acc.agentTypes.get(id) ?? 'subagent')
      l = newLane(id, label, ts)
      lanes.set(id, l)
    }
    return l
  }
  laneFor('main', events[0]?.ts ?? acc.calls[0]?.ts ?? '')
  for (const call of acc.calls) {
    const l = laneFor(call.lane, call.ts)
    touch(l, call.ts)
    l.calls++
    l.outputTokens += call.output
    l.peakContext = Math.max(l.peakContext, call.context)
  }
  for (const issue of acc.issues) {
    const l = laneFor(issue.lane, issue.ts)
    touch(l, issue.ts)
    if (ERROR_KINDS.has(issue.kind)) l.errors++
  }
  for (const ev of events) if (ev.agentId) touch(laneFor(ev.agentId, ev.ts), ev.ts)
  for (const [id] of hookAgentTypes) if (id.startsWith('cursor-subagent-')) touch(laneFor(id, id.slice('cursor-subagent-'.length)), id.slice('cursor-subagent-'.length))
  for (const [id, status] of laneStatus) { const l = lanes.get(id); if (l) l.status = status }
  if (events.length) touch(laneFor('main', events[0]!.ts), events[events.length - 1]!.ts)
  const laneList = [...lanes.values()].sort((a, b) => (a.id === 'main' ? -1 : b.id === 'main' ? 1 : a.firstTs.localeCompare(b.firstTs)))

  const stopReasons: Record<string, number> = {}
  for (const call of acc.calls) if (call.stopReason) stopReasons[call.stopReason] = (stopReasons[call.stopReason] ?? 0) + 1
  for (const ev of events) {
    if (ev.hookType === 'StopFailure') {
      // Claude Code names the API error type; Cursor only says the loop ended in an error.
      const key = ev.reason && ev.reason !== 'error' ? `api error: ${ev.reason}` : 'error'
      stopReasons[key] = (stopReasons[key] ?? 0) + 1
    }
    else if (provider === 'cursor' && ev.hookType === 'Stop') stopReasons[ev.reason ?? 'stop'] = (stopReasons[ev.reason ?? 'stop'] ?? 0) + 1
  }

  const peakContext = acc.calls.reduce((m, c) => Math.max(m, c.context), 0)
  const hookPeak = events.reduce((m, e) => Math.max(m, e.context?.tokens ?? 0), 0)
  const hookWindow = events.reduce((m, e) => Math.max(m, e.context?.windowSize ?? 0), 0)
  const peak = Math.max(peakContext, hookPeak)
  const window = hookWindow || (peak > DEFAULT_WINDOW ? LARGE_WINDOW : DEFAULT_WINDOW)
  const count = (k: DebugIssueKind): number => acc.issues.filter((i) => i.kind === k).length

  return {
    session: sessionId,
    provider,
    hasTranscript: files.main !== null,
    truncated: acc.truncated,
    window,
    calls: acc.calls,
    issues: acc.issues,
    compactions: acc.compactions,
    lanes: laneList,
    stopReasons,
    summary: {
      calls: acc.calls.length,
      inputTokens: acc.calls.reduce((s, c) => s + c.input + c.cacheWrite, 0),
      outputTokens: acc.calls.reduce((s, c) => s + c.output, 0),
      cacheReadTokens: acc.calls.reduce((s, c) => s + c.cacheRead, 0),
      peakContext: peak,
      apiErrors: count('api_error'),
      retries: count('retry'),
      stopFailures: count('stop_failure'),
      toolErrors: count('tool_error'),
      compactions: acc.compactions.length,
      subagents: laneList.length - 1,
      notifications: count('notification'),
      endReason,
    },
  }
}
