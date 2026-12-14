import { TOKEN_CONSTANTS, estimateTokens, type TokenConstants } from '../token-constants.js'

// ---------------------------------------------------------------------------
// Types describing a captured Anthropic Messages API request body.
// Intentionally loose (`unknown` for schema/content) — the proxy only ever
// needs to size these segments, never interpret them.
// ---------------------------------------------------------------------------

export interface CapturedAnthropicTool {
  name: string
  description?: string
  input_schema?: unknown
}

export interface CapturedAnthropicSystemBlock {
  type: string
  text: string
}

export interface CapturedAnthropicRequest {
  model?: string
  system?: string | CapturedAnthropicSystemBlock[]
  tools?: CapturedAnthropicTool[]
  messages?: unknown[]
}

export type SegmentCategory = 'system' | 'tool' | 'messages'

export interface RankedSegment {
  name: string
  category: SegmentCategory
  bytes: number
  tokens: number
}

export interface CapturedRequestBreakdown {
  segments: RankedSegment[]
  totalBytes: number
  totalTokens: number
  toolCount: number
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf-8')
}

function sizeSegment(name: string, category: SegmentCategory, text: string, constants: TokenConstants): RankedSegment {
  return { name, category, bytes: byteLength(text), tokens: estimateTokens(text, constants) }
}

function systemPromptText(system: CapturedAnthropicRequest['system']): string {
  if (!system) return ''
  if (typeof system === 'string') return system
  // Defensive: a captured request is `JSON.parse`'d off the wire with no
  // runtime shape validation (see server.ts). An unexpected shape here must
  // not throw and discard the ranked report for the entire capture session.
  if (!Array.isArray(system)) return ''
  return system.map((block) => block.text ?? '').join('\n')
}

/**
 * Compute real per-segment token sizes from a single captured Anthropic
 * Messages API request body. Ground truth for what a "tool" or "system
 * prompt" actually costs in tokens — used to replace the flat estimates in
 * token-constants.ts (see deriveCalibration below).
 */
export function analyzeCapturedRequest(
  body: CapturedAnthropicRequest,
  constants: TokenConstants = TOKEN_CONSTANTS,
): CapturedRequestBreakdown {
  const segments: RankedSegment[] = []

  const systemText = systemPromptText(body.system)
  if (systemText) {
    segments.push(sizeSegment('system prompt', 'system', systemText, constants))
  }

  // Defensive: same rationale as systemPromptText above — `tools` on a
  // captured request could be any shape at runtime, never trust the cast.
  const tools = Array.isArray(body.tools) ? body.tools : []
  for (const tool of tools) {
    const serialized = JSON.stringify({
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
    })
    segments.push(sizeSegment(tool.name, 'tool', serialized, constants))
  }

  if (body.messages && body.messages.length > 0) {
    const serialized = JSON.stringify(body.messages)
    segments.push(sizeSegment('conversation messages', 'messages', serialized, constants))
  }

  const totalBytes = segments.reduce((sum, s) => sum + s.bytes, 0)
  const totalTokens = segments.reduce((sum, s) => sum + s.tokens, 0)
  const toolCount = segments.filter((s) => s.category === 'tool').length

  return { segments, totalBytes, totalTokens, toolCount }
}

/** Descending by token size — largest context consumer first. */
export function rankSegments(breakdown: CapturedRequestBreakdown): RankedSegment[] {
  return [...breakdown.segments].sort((a, b) => b.tokens - a.tokens)
}

/** Article-style ranked markdown table — safe to print/write: names + counts only, never raw prompt content. */
export function renderMarkdownTable(breakdown: CapturedRequestBreakdown): string {
  const ranked = rankSegments(breakdown)
  const lines = [
    '# tokentracker proxy — captured request breakdown',
    '',
    `Captured ${ranked.length} segments · ${breakdown.totalTokens} tokens (~${breakdown.totalBytes} bytes) total, ${breakdown.toolCount} tool(s).`,
    '',
    '| Rank | Segment | Category | Tokens | Bytes |',
    '|---|---|---|---|---|',
    ...ranked.map((seg, i) => `| ${i + 1} | ${seg.name} | ${seg.category} | ${seg.tokens} | ${seg.bytes} |`),
  ]
  return lines.join('\n')
}

/**
 * Derive calibration overrides from ground-truth captures. Only produces the
 * keys it has real evidence for — a request with no tools/system segment
 * yields no overrides rather than guessing.
 */
export function deriveCalibration(breakdown: CapturedRequestBreakdown): Partial<TokenConstants> {
  const overrides: Partial<TokenConstants> = {}

  const toolSegments = breakdown.segments.filter((s) => s.category === 'tool')
  if (toolSegments.length > 0) {
    overrides.toolTokensOverhead = Math.round(
      toolSegments.reduce((sum, s) => sum + s.tokens, 0) / toolSegments.length,
    )
  }

  const systemSegment = breakdown.segments.find((s) => s.category === 'system')
  if (systemSegment) {
    overrides.systemBaseTokens = systemSegment.tokens
  }

  return overrides
}
