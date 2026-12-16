// Auto and Cursor's included models are priced at Cursor's overage rate and marked as estimates; third-party models
// keep their list price, which is what Cursor bills for them.
import { describe, it, expect } from 'vitest'
import { cursorIncludedCost, cursorIncludedRate, isCursorAutoModel } from './cursor-pricing.js'
import { priceCursorCall } from './cursor.js'
import type { ParsedProviderCall } from './types.js'

const call = (over: Partial<ParsedProviderCall>): ParsedProviderCall => ({
  provider: 'cursor', model: 'default', inputTokens: 1_000_000, outputTokens: 1_000_000,
  cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0,
  webSearchRequests: 0, costUSD: 0, tools: [], bashCommands: [], timestamp: '2026-12-16T00:00:00Z',
  speed: 'standard', deduplicationKey: 'k', userMessage: '', sessionId: 's',
  ...over,
} as ParsedProviderCall)

describe('Cursor overage pricing', () => {
  it('treats no model, "default" and "auto" as Auto', () => {
    for (const m of [null, undefined, '', 'default', 'Auto']) expect(isCursorAutoModel(m)).toBe(true)
    expect(isCursorAutoModel('composer-2.5')).toBe(false)
  })

  it('prices Auto at Composer 2.5 ($0.50 in, $2.50 out per million)', () => {
    expect(cursorIncludedCost('default', 1_000_000, 1_000_000)).toBeCloseTo(3.0, 6)
  })

  it('prices Composer and Grok, fast variants included, and leaves third-party models alone', () => {
    expect(cursorIncludedCost('composer-2.5', 1_000_000, 0)).toBeCloseTo(0.5, 6)
    expect(cursorIncludedCost('composer-2.5-fast', 1_000_000, 0)).toBeCloseTo(3, 6)
    expect(cursorIncludedCost('grok-4.7', 0, 1_000_000)).toBeCloseTo(6, 6)
    expect(cursorIncludedCost('grok-code-fast-1', 0, 1_000_000)).toBeCloseTo(12, 6)
    expect(cursorIncludedRate('claude-sonnet-4-5')).toBeNull()
    expect(cursorIncludedRate('gpt-5')).toBeNull()
  })

  it('marks Auto and included-model calls as estimates, priced at the overage rate', () => {
    const auto = priceCursorCall(call({ model: 'default' }))
    expect(auto.costUSD).toBeCloseTo(3.0, 6)
    expect(auto.costIsEstimated).toBe(true)
    const composer = priceCursorCall(call({ model: 'composer-1', cacheReadInputTokens: 1_000_000 }))
    expect(composer.costUSD).toBeCloseTo(3.2, 6)
    expect(composer.costIsEstimated).toBe(true)
    expect(priceCursorCall(call({ model: 'gpt-5' })).costIsEstimated).toBeUndefined()
  })
})
