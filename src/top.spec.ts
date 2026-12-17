import { describe, it, expect } from 'vitest'
import { fmtTokens } from './top.js'

describe('top fmtTokens', () => {
  it('keeps its lowercase k style with no decimals', () => {
    expect(fmtTokens(999)).toBe('999')
    expect(fmtTokens(1500)).toBe('2k')
    expect(fmtTokens(999_499)).toBe('999k')
  })

  it('moves values that would round to 1000k into M', () => {
    expect(fmtTokens(999_500)).toBe('1.0M')
    expect(fmtTokens(999_999)).toBe('1.0M')
    expect(fmtTokens(1_000_000)).toBe('1.0M')
  })
})
