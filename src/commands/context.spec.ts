import { describe, expect, it } from 'vitest'
import { renderView, renderStatusline, parseWatchInterval } from './context.js'
import type { ContextUsageView } from '../context-usage.js'
import { CONTEXT_WARN_THRESHOLD, CONTEXT_CRITICAL_THRESHOLD } from '../context-usage.js'

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeView(percentFull: number): ContextUsageView {
  return {
    source: 'claude',
    segments: [],
    total: Math.round(percentFull * 200_000),
    modelContext: 200_000,
    percentFull,
  }
}

// ---------------------------------------------------------------------------
// renderView tier coloring
// ---------------------------------------------------------------------------

describe('renderView tier coloring', () => {
  it('includes no color ANSI codes below warn threshold (69%)', () => {
    const view = makeView(0.69)
    const output = renderView(view)
    // Below warn threshold: no red or yellow ANSI escape codes
    expect(output).not.toMatch(/\x1b\[3[12]m/) // no red (31) or yellow (33)
  })

  it('includes warn color (yellow) at exactly warn threshold (70%)', () => {
    const view = makeView(CONTEXT_WARN_THRESHOLD) // 0.70
    const output = renderView(view)
    // Should contain yellow ANSI code (33m)
    expect(output).toMatch(/\x1b\[33m/)
    // Should NOT contain red
    expect(output).not.toMatch(/\x1b\[31m/)
  })

  it('includes critical color (red) at exactly critical threshold (90%)', () => {
    const view = makeView(CONTEXT_CRITICAL_THRESHOLD) // 0.90
    const output = renderView(view)
    // Should contain red ANSI code (31m)
    expect(output).toMatch(/\x1b\[31m/)
  })

  it('includes critical color (red) above critical threshold (95%)', () => {
    const view = makeView(0.95)
    const output = renderView(view)
    expect(output).toMatch(/\x1b\[31m/)
  })

  it('always shows percent and ring in output', () => {
    const view = makeView(0.50)
    const output = renderView(view)
    expect(output).toContain('50%')
    expect(output).toContain('[')
    expect(output).toContain(']')
  })
})

// ---------------------------------------------------------------------------
// renderStatusline single-line gauge
// ---------------------------------------------------------------------------

describe('renderStatusline', () => {
  it('prints a single-line percent · used/total gauge with no color below the warn threshold', () => {
    const view = makeView(0.62)
    const output = renderStatusline(view)
    expect(output).toBe('⬛ 62% · 124.0K/200.0K')
    expect(output).not.toMatch(/\x1b\[3[12]m/)
  })

  it('colors the gauge yellow at exactly the warn threshold (70%)', () => {
    const view = makeView(CONTEXT_WARN_THRESHOLD)
    const output = renderStatusline(view)
    expect(output).toMatch(/\x1b\[33m/)
    expect(output).not.toMatch(/\x1b\[31m/)
    expect(output).toContain('70%')
  })

  it('colors the gauge red at exactly the critical threshold (90%)', () => {
    const view = makeView(CONTEXT_CRITICAL_THRESHOLD)
    const output = renderStatusline(view)
    expect(output).toMatch(/\x1b\[31m/)
    expect(output).toContain('90%')
  })

  it('colors the gauge red above the critical threshold (95%)', () => {
    const view = makeView(0.95)
    const output = renderStatusline(view)
    expect(output).toMatch(/\x1b\[31m/)
  })

  it('renders on a single line with no newlines', () => {
    const view = makeView(0.42)
    const output = renderStatusline(view)
    expect(output).not.toContain('\n')
  })
})

// ---------------------------------------------------------------------------
// parseWatchInterval option parsing
// ---------------------------------------------------------------------------

describe('parseWatchInterval', () => {
  it('returns null when watch is false (one-shot mode)', () => {
    expect(parseWatchInterval(false)).toBeNull()
  })

  it('returns null when watch is undefined', () => {
    expect(parseWatchInterval(undefined)).toBeNull()
  })

  it('returns default 5s when watch is true (flag present with no value)', () => {
    expect(parseWatchInterval(true)).toBe(5)
  })

  it('parses a custom interval from string "10"', () => {
    expect(parseWatchInterval('10')).toBe(10)
  })

  it('parses a custom interval from string "2"', () => {
    expect(parseWatchInterval('2')).toBe(2)
  })

  it('throws for non-numeric strings', () => {
    expect(() => parseWatchInterval('abc')).toThrow('--watch interval must be a positive integer')
  })

  it('throws for zero', () => {
    expect(() => parseWatchInterval('0')).toThrow('--watch interval must be a positive integer')
  })

  it('throws for negative values', () => {
    expect(() => parseWatchInterval('-5')).toThrow('--watch interval must be a positive integer')
  })
})

describe('renderStatusline token units near 1M', () => {
  const view = (total: number, modelContext: number): ContextUsageView =>
    ({ source: 'claude', segments: [], total, modelContext, percentFull: total / modelContext })

  it('shows 999999 as 1.0M and 999949 as 999.9K', () => {
    expect(renderStatusline(view(999_999, 1_000_000))).toContain('1.0M/1.0M')
    expect(renderStatusline(view(999_949, 2_000_000))).toContain('999.9K/2.0M')
  })
})
