// Normalize Cursor agent hook payloads (~/.cursor/hooks.json, `hook-handler --provider cursor`) into the same
// TimelineEvent shape as Claude Code hooks, so `tokentracker serve` lists Cursor conversations next to Claude
// sessions. Only the fields mapped below are read; anything else in the payload (user_email, model,
// cursor_version, edit bodies, attachments) is never stored.
import { createHash } from 'crypto'
import { asString, cleanField, projectIdFromCwd } from './normalize.js'
import type { TimelineEvent } from './types.js'

// Observe-only events. The permission-gated ones (beforeShellExecution, beforeMCPExecution, beforeReadFile,
// preToolUse) are deliberately absent: answering them would bypass Cursor's own approval prompts.
export const CURSOR_HOOK_EVENTS = ['beforeSubmitPrompt', 'afterShellExecution', 'afterMCPExecution', 'afterFileEdit', 'stop'] as const
export type CursorHookEvent = (typeof CURSOR_HOOK_EVENTS)[number]

export function isCursorHookEvent(name: unknown): name is CursorHookEvent {
  return typeof name === 'string' && (CURSOR_HOOK_EVENTS as readonly string[]).includes(name)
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

export function normalizeCursorHookPayload(
  eventName: string,
  payload: unknown,
  now: () => Date = () => new Date(),
): TimelineEvent | null {
  if (!isCursorHookEvent(eventName)) return null
  const obj = (typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>
  const cwd = cursorCwd(obj)
  const ts = now().toISOString()
  const base = { ts, sessionId: cursorSessionId(obj['conversation_id']), projectId: cwd ? projectIdFromCwd(cwd) : '', cwd }

  switch (eventName) {
    case 'beforeSubmitPrompt': {
      const event: TimelineEvent = { ...base, hookType: 'UserPromptSubmit' }
      const prompt = cleanField(obj['prompt'])
      if (prompt !== undefined) event.prompt = prompt
      return event
    }
    case 'stop':
      return { ...base, hookType: 'Stop' }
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
    case 'afterFileEdit': {
      const filePath = typeof obj['file_path'] === 'string' ? obj['file_path'] : ''
      const edits = Array.isArray(obj['edits']) ? obj['edits'].length : 0
      const toolInput = cleanField({ file_path: filePath, edits })
      return { ...base, hookType: 'PostToolUse', toolName: 'Edit', toolUseId: toolUseIdFor(obj, ts, 'Edit', toolInput), toolInput }
    }
  }
}
