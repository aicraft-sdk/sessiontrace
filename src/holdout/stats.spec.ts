import { describe, it, expect } from 'vitest'
import { describeWindow, welchTTest } from './stats.js'

describe('describeWindow', () => {
  it('returns n=0, mean=0, stddev=0 for an empty array', () => {
    expect(describeWindow([])).toEqual({ n: 0, mean: 0, stddev: 0 })
  })

  it('returns n=1, correct mean, stddev=0 for a single value (variance undefined)', () => {
    expect(describeWindow([42])).toEqual({ n: 1, mean: 42, stddev: 0 })
  })

  it('computes mean and sample (Bessel-corrected) stddev correctly', () => {
    const result = describeWindow([100, 110, 90, 105, 95])
    expect(result.n).toBe(5)
    expect(result.mean).toBeCloseTo(100, 9)
    expect(result.stddev).toBeCloseTo(7.9057, 3)
  })

  it('throws a descriptive error citing the index/value for a NaN entry', () => {
    expect(() => describeWindow([100, NaN, 50])).toThrow(
      'describeWindow: totals[1] is not a finite number, got NaN',
    )
  })

  it('throws a descriptive error citing the index/value for an Infinity entry', () => {
    expect(() => describeWindow([100, 50, Infinity])).toThrow(
      'describeWindow: totals[2] is not a finite number, got Infinity',
    )
  })
})

describe('welchTTest', () => {
  it('returns insufficientData when either window has n < 2', () => {
    const empty = describeWindow([])
    const one = describeWindow([50])
    const enough = describeWindow([10, 20, 30])
    expect(welchTTest(empty, enough)).toEqual({
      insufficientData: true,
      reason: expect.stringContaining('control n=0'),
    })
    expect(welchTTest(enough, one)).toEqual({
      insufficientData: true,
      reason: expect.stringContaining('treatment n=1'),
    })
  })

  it('matches a hand-computed reference case (equal variance, equal n)', () => {
    // control: [100,110,90,105,95] mean=100 stddev=7.9057
    // treatment: [80,85,75,90,70] mean=80 stddev=7.9057
    // v1=v2=12.5, se=5, tStat=4.0, df=8 (equal-variance Welch reduces to pooled df here)
    const control = describeWindow([100, 110, 90, 105, 95])
    const treatment = describeWindow([80, 85, 75, 90, 70])
    const result = welchTTest(control, treatment)
    if (result.insufficientData) throw new Error('expected a computed result')
    expect(result.meanDiff).toBeCloseTo(20, 6)
    expect(result.tStat).toBeCloseTo(4.0, 6)
    expect(result.df).toBeCloseTo(8, 6)
    expect(result.ci95[0]).toBeCloseTo(8.47, 1)
    expect(result.ci95[1]).toBeCloseTo(31.53, 1)
    expect(result.pValue).toBeGreaterThan(0.002)
    expect(result.pValue).toBeLessThan(0.006)
  })

  it('handles unequal variance/unequal n without throwing (regression case)', () => {
    const control = describeWindow([100, 200, 50, 300, 10, 150])
    const treatment = describeWindow([90, 95, 88])
    const result = welchTTest(control, treatment)
    expect(result.insufficientData).toBe(false)
    if (!result.insufficientData) {
      expect(Number.isFinite(result.meanDiff)).toBe(true)
      expect(Number.isFinite(result.tStat)).toBe(true)
      expect(Number.isFinite(result.df)).toBe(true)
      expect(result.ci95[0]).toBeLessThanOrEqual(result.meanDiff)
      expect(result.ci95[1]).toBeGreaterThanOrEqual(result.meanDiff)
    }
  })

  it('is anti-symmetric under control/treatment swap (meanDiff and tStat flip sign, df/ci-width unchanged)', () => {
    const a = describeWindow([100, 110, 90, 105, 95])
    const b = describeWindow([80, 85, 75, 90, 70])
    const forward = welchTTest(a, b)
    const backward = welchTTest(b, a)
    if (forward.insufficientData || backward.insufficientData) throw new Error('expected computed results')
    expect(backward.meanDiff).toBeCloseTo(-forward.meanDiff, 6)
    expect(backward.tStat).toBeCloseTo(-forward.tStat, 6)
    expect(backward.df).toBeCloseTo(forward.df, 6)
  })

  it('never divides by zero when both windows have zero variance (degenerate case)', () => {
    const control = describeWindow([100, 100, 100])
    const treatmentSame = describeWindow([100, 100, 100])
    const treatmentDiff = describeWindow([90, 90, 90])
    const same = welchTTest(control, treatmentSame)
    const diff = welchTTest(control, treatmentDiff)
    expect(same.insufficientData).toBe(false)
    expect(diff.insufficientData).toBe(false)
    if (!same.insufficientData) {
      expect(same.meanDiff).toBe(0)
      expect(same.pValue).toBe(1)
      expect(same.ci95).toEqual([0, 0])
    }
    if (!diff.insufficientData) {
      expect(diff.meanDiff).toBe(10)
      expect(diff.pValue).toBe(0)
    }
  })

  it('treats floating-point-noise near-zero variance as zero variance (regression: [0.1,0.1,0.1] vs [0.2,0.2,0.2])', () => {
    // Pre-fix: describeWindow([0.1,0.1,0.1]).stddev ~= 1.7e-17 (not exactly
    // 0 — mean-division rounding noise), so `se === 0` missed it and tStat
    // computed to ~-4.5e15 with pValue silently rounding to 0: a spuriously
    // "infinitely certain" result built from a near-zero divisor rather than
    // real measured variance. Post-fix: se falls within the tolerance floor,
    // so the same well-defined zero-width-CI branch used for exact-zero
    // variance is taken instead.
    const control = describeWindow([0.1, 0.1, 0.1])
    const treatment = describeWindow([0.2, 0.2, 0.2])
    const result = welchTTest(control, treatment)
    if (result.insufficientData) throw new Error('expected a computed result')
    expect(result.ci95[0]).toBe(result.ci95[1]) // zero-width CI confirms the near-zero branch was taken
    expect(Number.isFinite(result.tStat)).toBe(false) // Infinity sentinel, not a spuriously precise finite value like -4.5e15
    expect(result.pValue).toBe(0)
    expect(result.meanDiff).toBeCloseTo(-0.1, 9)
  })
})
