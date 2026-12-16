// Normalize Cursor agent hook payloads (~/.cursor/hooks.json, `hook-handler --provider cursor`) into the same
// TimelineEvent shape as Claude Code hooks, so `sessiontrace serve` lists Cursor conversations next to Claude
// sessions. Only the fields mapped below are read; anything else in the payload (user_email, model,
// cursor_version, edit bodies, attachments) is never stored.
import { createHash } from 'crypto'
import { asString, cleanField, projectIdFromCwd } from './normalize.js'
import type { TimelineEvent } from './types.js'

// Observe-only events. The permission-gated ones (beforeShellExecution, beforeMCPExecution, beforeReadFile,
// preToolUse, subagentStart) are deliberately absent: answering them would bypass Cursor's own approval prompts or
// another hook's decision. sessionStart and sessionEnd are fire-and-forget in Cursor; the rest are cheap and fail-open.
export const CURSOR_HOOK_EVENTS = [
  'sessionStart', 'beforeSubmitPrompt', 'afterShellExecution', 'afterMCPExecution', 'afterFileEdit', 'postToolUseFailure',
  'afterAgentResponse', 'subagentStop', 'preCompact', 'stop', 'sessionEnd',
] as const

// Cursor cloud agents never fire afterMCPExecution; MCP calls arrive as postToolUse with tool_name `MCP:<tool>` (and,
// for HTTP servers, a redacted output). The cloud set swaps the one for the other, and the matcher keeps postToolUse
// to MCP tools so shell commands and edits are not recorded twice. sessionStart and sessionEnd never fire in the
// cloud, so the set leaves them out (a session there starts with its first prompt).
export const CURSOR_CLOUD_HOOK_EVENTS = [
  'beforeSubmitPrompt', 'afterShellExecution', 'postToolUse', 'afterFileEdit', 'postToolUseFailure',
  'afterAgentResponse', 'subagentStop', 'preCompact', 'stop',
] as const
export const CURSOR_HOOK_MATCHERS: Readonly<Record<string, string>> = { postToolUse: '^MCP:' }

/** Every event `hook-handler --provider cursor` accepts, local and cloud, in canonical order. */
export const CURSOR_ALL_HOOK_EVENTS = [
  'sessionStart', 'beforeSubmitPrompt', 'afterShellExecution', 'afterMCPExecution', 'postToolUse', 'afterFileEdit',
  'postToolUseFailure', 'afterAgentResponse', 'subagentStop', 'preCompact', 'stop', 'sessionEnd',
] as const
export type CursorHookEvent = (typeof CURSOR_ALL_HOOK_EVENTS)[number]

export function isCursorHookEvent(name: unknown): name is CursorHookEvent {
  return typeof name === 'string' && (CURSOR_ALL_HOOK_EVENTS as readonly string[]).includes(name)
}

const SESSION_PREFIX = 'cursor-'
// The server accepts session ids matching ^[a-zA-Z0-9_-]{1,128}$.
const MAX_SESSION_ID = 128

export function cursorSessionId(conversationId: unknown): string {
  if (typeof conversationId !== 'string' || conversationId.length === 0) return `${SESSION_PREFIX}unknown`
  const safe = conversationId.replace(/[^A-Za-z0-9_-]/g, '_')
  return (SESSION_PREFIX + safe).slice(0, MAX_SESSION_ID)
}

function cursorCwd(obj: Record<string, unknown>): string {
  const roots = obj['workspace_roots']
  if (Array.isArray(roots) && typeof roots[0] === 'string') return roots[0]
  return typeof obj['cwd'] === 'string' ? obj['cwd'] : ''
}

function durationOf(obj: Record<string, unknown>): number | undefined {
  for (const key of ['duration', 'duration_ms']) {
    const v = obj[key]
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return undefined
}

function firstDefined(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) return obj[key]
  return undefined
}

// One Cursor generation (agent turn) runs many tool calls, so generation_id alone is not unique. Suffix a short
// content hash so every tool call gets its own node in the timeline (and its own row in the SQLite dedupe index).
function toolUseIdFor(obj: Record<string, unknown>, ts: string, toolName: string, toolInput: string | undefined): string {
  const generation = typeof obj['generation_id'] === 'string' && obj['generation_id'] ? obj['generation_id'] : 'gen'
  const digest = createHash('sha1').update(`${generation}\0${ts}\0${toolName}\0${toolInput ?? ''}`).digest('hex').slice(0, 8)
  return `${generation}-${digest}`
}

function setOutput(event: TimelineEvent, raw: unknown): void {
  const toolOutput = cleanField(raw)
  if (toolOutput !== undefined) event.toolOutput = toolOutput
  const rawOutput = asString(raw)
  if (rawOutput !== undefined) event.toolOutputBytes = Buffer.byteLength(rawOutput, 'utf8')
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function shortString(value: unknown, max = 64): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined
}

// Cursor's tool names in postToolUseFailure, mapped onto the names the other Cursor events are recorded under.
function cursorToolName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name) return 'unknown'
  if (name.startsWith('MCP:')) return `mcp__cursor__${name.slice(4).trim() || 'unknown'}`
  if (name === 'Shell') return 'Bash'
  if (name === 'Write') return 'Edit'
  return name.slice(0, 128)
}

function redactedOutput(raw: unknown): { isError?: unknown } | null {
  let value = raw
  if (typeof raw === 'string') {
    if (!raw.includes('redacted')) return null
    try { value = JSON.parse(raw) } catch { return null }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return (value as Record<string, unknown>)['redacted'] === true ? (value as { isError?: unknown }) : null
}

export function normalizeCursorHookPayload(
  eventName: string,
  payload: unknown,
  now: () => Date = () => new Date(),
): TimelineEvent | null {
  if (!isCursorHookEvent(eventName)) return null
  const obj = (typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>
  const cwd = cursorCwd(obj)
  const ts = now().toISOString()
  // sessionStart and sessionEnd name the conversation `session_id` (the same value as conversation_id).
  const conversationId = obj['conversation_id'] ?? obj['session_id']
  const base = { ts, sessionId: cursorSessionId(conversationId), projectId: cwd ? projectIdFromCwd(cwd) : '', cwd }

  switch (eventName) {
    case 'beforeSubmitPrompt': {
      const event: TimelineEvent = { ...base, hookType: 'UserPromptSubmit' }
      const prompt = cleanField(obj['prompt'])
      if (prompt !== undefined) event.prompt = prompt
      return event
    }
    case 'stop': {
      // status: completed | aborted | error. An errored loop is recorded like Claude Code's StopFailure.
      const status = shortString(obj['status'])
      const event: TimelineEvent = { ...base, hookType: status === 'error' ? 'StopFailure' : 'Stop' }
      if (status !== undefined) event.reason = status
      if (status === 'error') event.isError = true
      return event
    }
    case 'sessionStart': {
      const event: TimelineEvent = { ...base, hookType: 'SessionStart' }
      const mode = shortString(obj['composer_mode'])
      const source = obj['is_background_agent'] === true ? (mode ? `background ${mode}` : 'background') : mode
      if (source !== undefined) event.sessionSource = source
      return event
    }
    case 'sessionEnd': {
      const reason = shortString(obj['reason'])
      const event: TimelineEvent = { ...base, hookType: 'SessionEnd' }
      if (reason !== undefined) event.reason = reason
      const detail = cleanField(shortString(obj['error_message'], Number.MAX_SAFE_INTEGER) ?? shortString(obj['final_status'], Number.MAX_SAFE_INTEGER))
      if (detail !== undefined) event.detail = detail
      if (reason === 'error') event.isError = true
      const durationMs = durationOf(obj)
      if (durationMs !== undefined) event.durationMs = durationMs
      return event
    }
    case 'afterAgentResponse': {
      const event: TimelineEvent = { ...base, hookType: 'AgentResponse' }
      const detail = cleanField(shortString(obj['text'], Number.MAX_SAFE_INTEGER))
      if (detail !== undefined) event.detail = detail
      return event
    }
    case 'preCompact': {
      const event: TimelineEvent = { ...base, hookType: 'PreCompact' }
      const trigger = shortString(obj['trigger'])
      if (trigger !== undefined) event.reason = trigger
      const context: NonNullable<TimelineEvent['context']> = {}
      const tokens = finiteNumber(obj['context_tokens'])
      const windowSize = finiteNumber(obj['context_window_size'])
      const percent = finiteNumber(obj['context_usage_percent'])
      const messages = finiteNumber(obj['message_count'])
      if (tokens !== undefined) context.tokens = tokens
      if (windowSize !== undefined) context.windowSize = windowSize
      if (percent !== undefined) context.percent = percent
      if (messages !== undefined) context.messages = messages
      if (Object.keys(context).length > 0) event.context = context
      return event
    }
    case 'subagentStop': {
      // status: completed | error | aborted.
      const event: TimelineEvent = { ...base, hookType: 'SubagentStop' }
      const agentType = shortString(obj['subagent_type'], 128)
      if (agentType !== undefined) event.agentType = agentType
      const status = shortString(obj['status'])
      if (status !== undefined) event.reason = status
      if (status === 'error') event.isError = true
      const detail = cleanField(['summary', 'description', 'task'].map((k) => shortString(obj[k], Number.MAX_SAFE_INTEGER)).find((v) => v !== undefined))
      if (detail !== undefined) event.detail = detail
      const durationMs = durationOf(obj)
      if (durationMs !== undefined) event.durationMs = durationMs
      return event
    }
    case 'postToolUseFailure': {
      // A tool that failed, timed out or was denied. Recorded as an errored tool call, with the failure type as reason.
      const toolName = cursorToolName(obj['tool_name'])
      const toolInput = cleanField(obj['tool_input'])
      const ownId = shortString(obj['tool_use_id'], 128)
      const event: TimelineEvent = {
        ...base, hookType: 'PostToolUse', toolName, isError: true,
        toolUseId: ownId ?? toolUseIdFor(obj, ts, toolName, toolInput),
      }
      if (toolInput !== undefined) event.toolInput = toolInput
      setOutput(event, obj['error_message'])
      const failure = obj['is_interrupt'] === true ? 'interrupted' : shortString(obj['failure_type'])
      if (failure !== undefined) event.reason = failure
      const durationMs = durationOf(obj)
      if (durationMs !== undefined) event.durationMs = durationMs
      return event
    }
    case 'afterShellExecution': {
      const toolInput = cleanField(obj['command'])
      const event: TimelineEvent = { ...base, hookType: 'PostToolUse', toolName: 'Bash', toolUseId: toolUseIdFor(obj, ts, 'Bash', toolInput) }
      if (toolInput !== undefined) event.toolInput = toolInput
      setOutput(event, firstDefined(obj, ['output', 'stdout']))
      const durationMs = durationOf(obj)
      if (durationMs !== undefined) event.durationMs = durationMs
      return event
    }
    case 'afterMCPExecution': {
      const tool = typeof obj['tool_name'] === 'string' && obj['tool_name'] ? obj['tool_name'] : 'unknown'
      const serverField = firstDefined(obj, ['server', 'server_name'])
      const server = typeof serverField === 'string' && serverField ? serverField : 'cursor'
      const toolName = `mcp__${server}__${tool}`
      const toolInput = cleanField(obj['tool_input'])
      const event: TimelineEvent = { ...base, hookType: 'PostToolUse', toolName, toolUseId: toolUseIdFor(obj, ts, toolName, toolInput) }
      if (toolInput !== undefined) event.toolInput = toolInput
      setOutput(event, firstDefined(obj, ['result_json', 'result', 'tool_output']))
      const durationMs = durationOf(obj)
      if (durationMs !== undefined) event.durationMs = durationMs
      return event
    }
    case 'postToolUse': {
      // Only MCP tools: the other tools already arrive through afterShellExecution and afterFileEdit.
      const rawName = typeof obj['tool_name'] === 'string' ? obj['tool_name'] : ''
      if (!rawName.startsWith('MCP:')) return null
      const tool = rawName.slice(4).trim() || 'unknown'
      const toolName = `mcp__cursor__${tool}`
      const toolInput = cleanField(obj['tool_input'])
      const event: TimelineEvent = { ...base, hookType: 'PostToolUse', toolName, toolUseId: toolUseIdFor(obj, ts, toolName, toolInput) }
      if (toolInput !== undefined) event.toolInput = toolInput
      const output = obj['tool_output']
      const redacted = redactedOutput(output)
      if (redacted) {
        // HTTP MCP servers run on Cursor's backend: the hook gets {"redacted":true} instead of the result.
        if (redacted.isError === true) event.isError = true
      } else {
        setOutput(event, output)
      }
      const durationMs = durationOf(obj)
      if (durationMs !== undefined) event.durationMs = durationMs
      return event
    }
    case 'afterFileEdit': {
      const filePath = typeof obj['file_path'] === 'string' ? obj['file_path'] : ''
      const edits = Array.isArray(obj['edits']) ? obj['edits'].length : 0
      const toolInput = cleanField({ file_path: filePath, edits })
      return { ...base, hookType: 'PostToolUse', toolName: 'Edit', toolUseId: toolUseIdFor(obj, ts, 'Edit', toolInput), toolInput }
    }
  }
}
