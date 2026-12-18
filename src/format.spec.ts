import { describe, expect, it } from 'vitest'
import { formatTokens } from './format.js'

describe('formatTokens', () => {
  it('keeps small counts as they are', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(999)).toBe('999')
  })

  it('uses K below a million', () => {
    expect(formatTokens(1_000)).toBe('1.0K')
    expect(formatTokens(999_949)).toBe('999.9K')
  })

  it('rolls over to M where K would round up to 1000.0K', () => {
    expect(formatTokens(999_950)).toBe('1.0M')
    expect(formatTokens(999_999)).toBe('1.0M')
    expect(formatTokens(1_500_000)).toBe('1.5M')
  })
})
