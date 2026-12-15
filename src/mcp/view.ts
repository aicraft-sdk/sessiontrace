// What the MCP tools hand back to an agent, and the rules that keep it small and scrubbed.
//
// Everything a tool returns lands in the agent's context and from there goes to its model provider. So by default a
// result holds metadata (tools, times, counts, error kinds), and text from the session (tool input, tool output,
// prompts, error details) only as short snippets that have passed the work log's secret scrubber.

import { sep } from 'node:path'
import { cleanText } from '../worklog/scrub.js'
import type { TimelineEvent } from '../timeline/types.js'

export const INPUT_SNIPPET_CHARS = 160
export const TEXT_SNIPPET_CHARS = 400

/** One scrubbed line of at most `max` characters, or undefined for empty input. */
export function snippet(raw: string | undefined, max: number): string | undefined {
  if (!raw) return undefined
  const text = cleanText(raw)
  if (!text) return undefined
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Which project a request is about. `undefined` means "the agent's own project" (the server's default, which may
 * itself be null when the client started us outside any project); `*` or `all` means every project.
 */
export type ProjectScope = { kind: 'all' } | { kind: 'path'; path: string } | { kind: 'match'; text: string }

export function resolveScope(requested: string | undefined, defaultProject: string | null): ProjectScope {
  const r = requested?.trim()
  if (r === '*' || r?.toLowerCase() === 'all') return { kind: 'all' }
  if (r) return r.startsWith('/') || /^[A-Za-z]:[\\/]/.test(r) ? { kind: 'path', path: stripSep(r) } : { kind: 'match', text: r.toLowerCase() }
  return defaultProject ? { kind: 'path', path: stripSep(defaultProject) } : { kind: 'all' }
}

function stripSep(p: string): string {
  return p.length > 1 && (p.endsWith('/') || p.endsWith('\\')) ? p.slice(0, -1) : p
}

/** Claude Code's project directory name for a path: every character other than a letter or digit becomes '-'. */
export function encodeProjectDir(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, '-')
}

/**
 * A path scope matches the directory itself and anything below it (an agent working in a subfolder), and the encoded
 * project directory name the cost parser reports for it (its decoded path is lossy: a '-' in a folder name reads as '/').
 */
export function inScope(scope: ProjectScope, ...paths: Array<string | undefined>): boolean {
  if (scope.kind === 'all') return true
  for (const p of paths) {
    if (!p) continue
    if (scope.kind === 'path') {
      if (p === scope.path || p.startsWith(scope.path + sep) || p.startsWith(scope.path + '/')) return true
      if (p === encodeProjectDir(scope.path)) return true
    } else if (p.toLowerCase().includes(scope.text)) {
      return true
    }
  }
  return false
}

export function describeScope(scope: ProjectScope): string {
  if (scope.kind === 'all') return 'all projects'
  return scope.kind === 'path' ? scope.path : `projects matching "${scope.text}"`
}

/** Since/until arguments: ISO timestamps or a relative window like 30m, 6h, 7d. */
export function parseWhen(value: string | undefined, nowMs: number, name: string): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const rel = /^(\d+)\s*([mhd])$/i.exec(value.trim())
  if (rel) {
    const n = Number(rel[1])
    const unit = rel[2]!.toLowerCase()
    const ms = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
    return new Date(nowMs - n * ms).toISOString()
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) throw new RangeError(`${name} must be an ISO 8601 timestamp or a window like 30m, 6h or 7d`)
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) throw new RangeError(`${name} must be an ISO 8601 timestamp or a window like 30m, 6h or 7d`)
  return new Date(ms).toISOString()
}

export type CompactEvent = {
  ts: string
  event: string
  tool?: string
  input?: string
  error?: true
  durationMs?: number
  reason?: string
  detail?: string
  agentType?: string
  subagent?: true
  output?: string
  prompt?: string
  tokens?: TimelineEvent['tokens']
  context?: TimelineEvent['context']
  sessionId?: string
  cwd?: string
}

/**
 * One event as the agent sees it. Tool input is always a short scrubbed snippet; tool output and prompts only when
 * `includeText` is set. A lifecycle `detail` (an API error, a notification, a subagent's last message) is kept as a
 * snippet because it is often the answer to "why did this stop".
 */
export function compactEvent(e: TimelineEvent, opts: { includeText?: boolean; withSession?: boolean } = {}): CompactEvent {
  const out: CompactEvent = { ts: e.ts, event: e.hookType }
  if (e.toolName) out.tool = e.toolName
  const input = snippet(e.toolInput, INPUT_SNIPPET_CHARS)
  if (input) out.input = input
  if (isErrorEvent(e)) out.error = true
  if (typeof e.durationMs === 'number') out.durationMs = e.durationMs
  if (e.reason) out.reason = e.reason
  const detail = snippet(e.detail, TEXT_SNIPPET_CHARS)
  if (detail) out.detail = detail
  if (e.agentType) out.agentType = e.agentType
  if (e.isSidechain || e.agentId) out.subagent = true
  if (e.tokens) out.tokens = e.tokens
  if (e.context) out.context = e.context
  if (opts.includeText) {
    const output = snippet(e.toolOutput, TEXT_SNIPPET_CHARS)
    if (output) out.output = output
    const prompt = snippet(e.prompt, TEXT_SNIPPET_CHARS)
    if (prompt) out.prompt = prompt
  }
  if (opts.withSession) {
    out.sessionId = e.sessionId
    if (e.cwd) out.cwd = e.cwd
  }
  return out
}

/** A failed tool call: the host said so, or the output has Claude Code's error shape. */
export function isErrorEvent(e: TimelineEvent): boolean {
  if (e.isError === true) return true
  return e.hookType === 'PostToolUse' && typeof e.toolOutput === 'string' && e.toolOutput.startsWith('Error:')
}

export const round2 = (n: number): number => Math.round(n * 100) / 100
export const round4 = (n: number): number => Math.round(n * 10_000) / 10_000
