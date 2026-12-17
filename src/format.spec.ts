import { describe, it, expect } from 'vitest'
import { formatTokens } from './format.js'

describe('formatTokens', () => {
  it('keeps plain counts, K and M as before', () => {
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1000)).toBe('1.0K')
    expect(formatTokens(124_000)).toBe('124.0K')
    expect(formatTokens(1_000_000)).toBe('1.0M')
    expect(formatTokens(2_500_000)).toBe('2.5M')
  })

  it('shows values that would round to 1000.0K as M', () => {
    expect(formatTokens(999_999)).toBe('1.0M')
    expect(formatTokens(999_950)).toBe('1.0M')
  })

  it('keeps 999.9K just below the rounding edge', () => {
    expect(formatTokens(999_949)).toBe('999.9K')
  })
})
