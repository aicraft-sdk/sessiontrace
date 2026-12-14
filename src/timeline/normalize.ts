import { stripAnsi } from '../format.js'
import { type HookType, type TimelineEvent, MAX_FIELD_BYTES } from './types.js'

// Claude Code encodes a working directory into the projects/ dir name
// by replacing '/' with '-' (e.g. '/Users/david/foo' →
// '-Users-david-foo'). Mirror that so our timeline events sit next to
// the existing token-tracking session files in the same project key.
export function projectIdFromCwd(cwd: string): string {
  return cwd.replace(/\//g, '-')
}

function truncate(s: string, max: number = MAX_FIELD_BYTES): string {
  if (s.length <= max) return s
  return s.slice(0, max) + '…[truncated]'
}

export function asString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

export function cleanField(value: unknown): string | undefined {
  const raw = asString(value)
  if (raw === undefined) return undefined
  return truncate(stripAnsi(raw))
}

const KNOWN_HOOK_TYPES: ReadonlySet<HookType> = new Set<HookType>([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'UserPromptSubmit',
])

function asHookType(name: unknown): HookType | undefined {
  if (typeof name !== 'string') return undefined
  return KNOWN_HOOK_TYPES.has(name as HookType) ? (name as HookType) : undefined
}

// Normalize a Claude Code hook stdin payload into a TimelineEvent.
// `eventName` is what the CLI was invoked with (e.g. --event PreToolUse);
// the payload may also carry `hook_event_name` — they should agree, but
// the CLI flag wins because that's what the hook wiring guarantees.
export function normalizeClaudeHookPayload(
  eventName: string,
  payload: unknown,
  now: () => Date = () => new Date(),
): TimelineEvent | null {
  const hookType = asHookType(eventName)
  if (!hookType) return null

  const obj = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>

  const cwd = typeof obj['cwd'] === 'string' ? obj['cwd'] : (typeof obj['CWD'] === 'string' ? obj['CWD'] : '')
  const sessionId = typeof obj['session_id'] === 'string' ? obj['session_id'] : ''
  const event: TimelineEvent = {
    ts: now().toISOString(),
    sessionId,
    projectId: cwd ? projectIdFromCwd(cwd) : '',
    cwd,
    hookType,
  }

  const toolName = obj['tool_name']
  if (typeof toolName === 'string') event.toolName = toolName

  const toolUseId = obj['tool_use_id']
  if (typeof toolUseId === 'string') event.toolUseId = toolUseId

  if (hookType === 'PreToolUse' || hookType === 'PostToolUse') {
    const toolInput = cleanField(obj['tool_input'])
    if (toolInput !== undefined) event.toolInput = toolInput
  }
  if (hookType === 'PostToolUse') {
    const toolOutput = cleanField(obj['tool_response'] ?? obj['tool_output'])
    if (toolOutput !== undefined) event.toolOutput = toolOutput
    if (obj['is_error'] === true) event.isError = true
    // Capture raw byte size of tool output BEFORE cleanField() truncation.
    // This is the authoritative size for the mega_output anomaly detector.
    const rawOutput = asString(obj['tool_response'] ?? obj['tool_output'])
    if (rawOutput !== undefined) {
      event.toolOutputBytes = Buffer.byteLength(rawOutput, 'utf8')
    }
  }

  if (hookType === 'SessionStart') {
    const source = obj['source']
    if (typeof source === 'string') event.sessionSource = source
  }

  if (hookType === 'UserPromptSubmit') {
    const prompt = cleanField(obj['prompt'])
    if (prompt !== undefined) event.prompt = prompt
  }

  const usage = obj['usage']
  if (usage && typeof usage === 'object') {
    const u = usage as Record<string, unknown>
    const tokens: NonNullable<TimelineEvent['tokens']> = {}
    if (typeof u['input_tokens'] === 'number') tokens.input = u['input_tokens']
    if (typeof u['output_tokens'] === 'number') tokens.output = u['output_tokens']
    if (typeof u['cache_read_input_tokens'] === 'number') tokens.cacheRead = u['cache_read_input_tokens']
    if (typeof u['cache_creation_input_tokens'] === 'number') tokens.cacheWrite = u['cache_creation_input_tokens']
    if (Object.keys(tokens).length > 0) event.tokens = tokens
  }

  return event
}
