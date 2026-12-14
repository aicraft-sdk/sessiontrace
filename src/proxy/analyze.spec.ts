import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  analyzeCapturedRequest,
  rankSegments,
  renderMarkdownTable,
  deriveCalibration,
  type CapturedAnthropicRequest,
} from './analyze.js'
import { DEFAULT_TOKEN_CONSTANTS } from '../token-constants.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixture: CapturedAnthropicRequest = JSON.parse(
  readFileSync(join(here, '__fixtures__', 'sample-request.json'), 'utf-8'),
)

// Independent re-computation of the same byte→token formula, kept separate
// from analyze.ts's own implementation so this test proves the module's
// arithmetic instead of just echoing it back.
function independentTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf-8') / DEFAULT_TOKEN_CONSTANTS.charsPerToken)
}

describe('analyzeCapturedRequest — realistic captured request fixture', () => {
  it('produces one segment per tool plus a system-prompt segment, each with real byte/token sizes', () => {
    const breakdown = analyzeCapturedRequest(fixture)

    const toolSegments = breakdown.segments.filter((s) => s.category === 'tool')
    expect(toolSegments.map((s) => s.name).sort()).toEqual(['Bash', 'Edit', 'Grep', 'Read'])
    expect(breakdown.toolCount).toBe(4)

    const bashSegment = toolSegments.find((s) => s.name === 'Bash')!
    const expectedBashSerialized = JSON.stringify({
      name: fixture.tools![0]!.name,
      description: fixture.tools![0]!.description,
      input_schema: fixture.tools![0]!.input_schema,
    })
    expect(bashSegment.bytes).toBe(Buffer.byteLength(expectedBashSerialized, 'utf-8'))
    expect(bashSegment.tokens).toBe(independentTokens(expectedBashSerialized))

    const systemSegment = breakdown.segments.find((s) => s.category === 'system')!
    const systemText = (fixture.system as Array<{ text: string }>).map((b) => b.text).join('\n')
    expect(systemSegment.tokens).toBe(independentTokens(systemText))
  })

  it('computes a total that equals the sum of every segment (no dropped or double-counted segments)', () => {
    const breakdown = analyzeCapturedRequest(fixture)
    const sumTokens = breakdown.segments.reduce((sum, s) => sum + s.tokens, 0)
    const sumBytes = breakdown.segments.reduce((sum, s) => sum + s.bytes, 0)
    expect(breakdown.totalTokens).toBe(sumTokens)
    expect(breakdown.totalBytes).toBe(sumBytes)
    expect(breakdown.totalTokens).toBeGreaterThan(0)
  })
})

describe('rankSegments — sorted descending by token size', () => {
  it('sorts the Bash tool (longest description+schema) ahead of the shorter Grep tool', () => {
    const breakdown = analyzeCapturedRequest(fixture)
    const ranked = rankSegments(breakdown)

    for (let i = 1; i < ranked.length; i++) {
      expect(ranked[i - 1]!.tokens).toBeGreaterThanOrEqual(ranked[i]!.tokens)
    }

    const bashIndex = ranked.findIndex((s) => s.name === 'Bash')
    const grepIndex = ranked.findIndex((s) => s.name === 'Grep')
    expect(bashIndex).toBeLessThan(grepIndex)
  })
})

describe('renderMarkdownTable — article-style ranked output', () => {
  it('renders a markdown table with rows in descending-token order and a total line', () => {
    const breakdown = analyzeCapturedRequest(fixture)
    const table = renderMarkdownTable(breakdown)

    expect(table).toContain('| Rank | Segment | Category | Tokens | Bytes |')
    expect(table).toContain(String(breakdown.totalTokens))

    const ranked = rankSegments(breakdown)
    const bashLineIndex = table.indexOf('| 1 | Bash |')
    expect(bashLineIndex).toBeGreaterThanOrEqual(0)
    // First data row must be the top-ranked segment.
    expect(table.split('\n').some((line) => line.startsWith(`| 1 | ${ranked[0]!.name} |`))).toBe(true)
  })
})

describe('deriveCalibration — tuning constants from ground truth', () => {
  it('derives systemBaseTokens from the captured system-prompt segment and toolTokensOverhead from the tool average', () => {
    const breakdown = analyzeCapturedRequest(fixture)
    const calibration = deriveCalibration(breakdown)

    const toolSegments = breakdown.segments.filter((s) => s.category === 'tool')
    const expectedAvg = Math.round(toolSegments.reduce((s, seg) => s + seg.tokens, 0) / toolSegments.length)

    expect(calibration.toolTokensOverhead).toBe(expectedAvg)
    expect(calibration.systemBaseTokens).toBe(
      breakdown.segments.find((s) => s.category === 'system')!.tokens,
    )
  })

  it('returns an empty override set when the captured request has no tools and no system segment', () => {
    const empty = analyzeCapturedRequest({ messages: [{ role: 'user', content: 'hi' }] })
    const calibration = deriveCalibration(empty)
    expect(calibration).toEqual({})
  })
})

describe('analyzeCapturedRequest — defensive against unexpected captured shapes', () => {
  it('does not throw when `tools` is not an array (unexpected captured shape)', () => {
    const malformed = { system: 'hi', tools: { not: 'an array' } } as unknown as CapturedAnthropicRequest
    expect(() => analyzeCapturedRequest(malformed)).not.toThrow()
    const breakdown = analyzeCapturedRequest(malformed)
    expect(breakdown.toolCount).toBe(0)
    expect(breakdown.segments.some((s) => s.category === 'system')).toBe(true)
  })

  it('does not throw when `system` is a non-array, non-string object (unexpected captured shape)', () => {
    const malformed = { system: { unexpected: 'shape' }, tools: [] } as unknown as CapturedAnthropicRequest
    expect(() => analyzeCapturedRequest(malformed)).not.toThrow()
    const breakdown = analyzeCapturedRequest(malformed)
    expect(breakdown.segments.some((s) => s.category === 'system')).toBe(false)
  })

  it('does not throw when a system block in the array is missing a `text` field', () => {
    const malformed = {
      system: [{ type: 'text' }, { type: 'text', text: 'real text' }],
    } as unknown as CapturedAnthropicRequest
    expect(() => analyzeCapturedRequest(malformed)).not.toThrow()
  })
})
