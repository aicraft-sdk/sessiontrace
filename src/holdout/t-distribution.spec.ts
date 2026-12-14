import { describe, it, expect } from 'vitest'
import {
  tDistributionCDF,
  tDistributionInverseCDF,
  logGamma,
  regularizedIncompleteBetaXY,
} from './t-distribution.js'

describe('tDistributionCDF', () => {
  it('is exactly 0.5 at t=0 for any df', () => {
    for (const df of [1, 2, 5, 10, 30, 100]) {
      expect(tDistributionCDF(0, df)).toBeCloseTo(0.5, 9)
    }
  })

  it('is monotonically increasing in t', () => {
    const df = 10
    const ts = [-5, -2, -1, 0, 1, 2, 5]
    const cdfs = ts.map(t => tDistributionCDF(t, df))
    for (let i = 1; i < cdfs.length; i++) expect(cdfs[i]).toBeGreaterThan(cdfs[i - 1]!)
  })

  it('is symmetric: CDF(-t, df) = 1 - CDF(t, df)', () => {
    const df = 8
    for (const t of [0.5, 1.5, 3, 4.0]) {
      expect(tDistributionCDF(-t, df)).toBeCloseTo(1 - tDistributionCDF(t, df), 6)
    }
  })

  it('matches a known reference point: t=4.0, df=8 gives CDF close to 0.998', () => {
    // Two-tailed p-value for t=4.0, df=8 is ~0.004, so CDF(4.0, 8) ~= 1 - 0.004/2 = 0.998
    expect(tDistributionCDF(4.0, 8)).toBeGreaterThan(0.996)
    expect(tDistributionCDF(4.0, 8)).toBeLessThan(0.999)
  })
})

describe('tDistributionInverseCDF (two-tailed 95% critical values)', () => {
  // Standard t-table reference values for p=0.975 (two-tailed alpha=0.05).
  const table: Array<[number, number]> = [
    [1, 12.706],
    [5, 2.571],
    [10, 2.228],
    [30, 2.042],
    [120, 1.980],
  ]

  it.each(table)('df=%i -> t_crit ~= %f', (df, expected) => {
    expect(tDistributionInverseCDF(0.975, df)).toBeCloseTo(expected, 1)
  })

  it('approaches the normal-distribution critical value (1.96) for very large df', () => {
    expect(tDistributionInverseCDF(0.975, 1_000_000)).toBeCloseTo(1.96, 1)
  })

  it('round-trips through tDistributionCDF', () => {
    const df = 15
    const tCrit = tDistributionInverseCDF(0.975, df)
    expect(tDistributionCDF(tCrit, df)).toBeCloseTo(0.975, 3)
  })

  it('throws for p=NaN (NaN is not caught by a bare p <= 0 || p >= 1 range check)', () => {
    expect(() => tDistributionInverseCDF(NaN, 10)).toThrow()
  })

  it('throws instead of silently clamping when the true critical value falls outside the bisection bracket (extreme p, low df)', () => {
    // True value for p=0.9999, df=1 is ~3183.10, far outside [-1000, 1000] —
    // must not silently return a boundary-clamped 1000.
    expect(() => tDistributionInverseCDF(0.9999, 1)).toThrow()
  })
})

describe('df validation', () => {
  it.each([0, -1, NaN, Infinity, -Infinity])('tDistributionCDF throws for invalid df=%s', df => {
    expect(() => tDistributionCDF(0, df)).toThrow()
  })

  it.each([0, -1, NaN, Infinity, -Infinity])('tDistributionInverseCDF throws for invalid df=%s', df => {
    expect(() => tDistributionInverseCDF(0.5, df)).toThrow()
  })
})

describe('logGamma', () => {
  it.each([0, -1, -2, -3])('throws for x=%i (Gamma function pole/undefined region)', x => {
    expect(() => logGamma(x)).toThrow()
  })
})

describe('regularizedIncompleteBetaXY', () => {
  it('throws instead of silently returning a non-converged partial result (extreme comparable a, b)', () => {
    // a=b=1e6 at x=0.5 (y=1-x=0.5, cancellation-free since both are literals
    // here) does not satisfy betaContinuedFraction's |del-1| < EPSILON break
    // condition within 200 iterations for this implementation — it must
    // signal non-convergence rather than return the partial sum.
    expect(() => regularizedIncompleteBetaXY(0.5, 0.5, 1e6, 1e6)).toThrow()
  })
})

describe('df ceiling (round-2 remediation: large-df CDF non-monotonicity)', () => {
  // Root cause: regularizedIncompleteBeta's `x >= 1` early return fires on
  // floating-point rounding of x = df/(df+t*t) for extreme df, making
  // tDistributionCDF non-monotonic near t=0 — this silently defeats the
  // post-bisection convergence check for p close to 0.5. Confirmed: without
  // a ceiling, tDistributionInverseCDF(0.5000001, 1e15) silently returns
  // 0.25 (true value ~1.25e-6, wrong by ~200,000x) because
  // tDistributionCDF(0.25, 1e15) evaluates to exactly 0.5, passing the
  // 1e-6 tolerance check.
  it('throws a clear ceiling-exceeded message for df far beyond the supported maximum (closes the silent-wrong-answer gap)', () => {
    expect(() => tDistributionInverseCDF(0.5000001, 1e15)).toThrow(/maximum supported/)
  })

  it('throws the same clear ceiling message (not a confusing "failed to converge" message) for p near 0.5 at a large df beyond the ceiling', () => {
    // Without the ceiling, this combination previously threw a confusing
    // "failed to converge" error (bisection landing outside tolerance in
    // the CDF's flat region near t=0) instead of an accurate one.
    expect(() => tDistributionInverseCDF(0.500001, 1e7)).toThrow(/maximum supported/)
    expect(() => tDistributionInverseCDF(0.500001, 1e7)).not.toThrow(/failed to converge/)
  })

  it('still computes correctly at df=1,000,000 with p=0.975 (matches the pre-existing large-df reference test — ceiling must not regress it)', () => {
    expect(tDistributionInverseCDF(0.975, 1_000_000)).toBeCloseTo(1.96, 1)
  })
})

describe('df underflow (round-2 remediation: confusing error message)', () => {
  it('throws a df-specific message (not a logGamma-internal-x message) when df is so small that df/2 underflows to zero', () => {
    expect(() => tDistributionInverseCDF(0.5, Number.MIN_VALUE)).toThrow(/degrees of freedom/)
    expect(() => tDistributionInverseCDF(0.5, Number.MIN_VALUE)).not.toThrow(/logGamma/)
  })
})

describe('p type validation (round-2 remediation: numeric-string coercion)', () => {
  it('throws for a numeric-string p instead of silently coercing it through the relational range check', () => {
    // '0.5' > 0 and '0.5' < 1 both evaluate true via JS relational-operator
    // coercion, so a bare `!(p > 0 && p < 1)` check alone lets strings
    // through undetected at the type boundary.
    expect(() => tDistributionInverseCDF('0.5' as unknown as number, 10)).toThrow()
  })
})

// Round 3 remediation: root cause of the silent-wrong-answer bug.
//
// Root cause: regularizedIncompleteBeta's `x >= 1` early return fires
// whenever floating-point rounding of x = df/(df+t*t) collapses to exactly
// 1.0 — not just at the true mathematical boundary t=0. Because 1-x was
// derived via a large-number subtraction (1 - df/(df+t*t)) inside
// regularizedIncompleteBeta, precision was lost near t=0, creating an
// exactly-flat CDF=0.5 plateau over a t-interval around 0 whose half-width
// GROWS with df. tDistributionInverseCDF's post-bisection tolerance check
// (|CDF(result) - p| < 1e-6) only verifies the CDF *value* matches, not that
// the returned t is the true root — so whenever p lands inside that
// plateau, bisection converges to an arbitrary point inside the flat
// region, the tolerance check trivially passes (CDF really is 0.5 there),
// and a wrong t is silently returned.
//
// Fix (Option A): tDistributionCDF now computes y = 1-x directly as
// t*t/(df+t*t) instead of deriving it by subtraction from the already-
// rounded x, eliminating the catastrophic cancellation and closing the
// plateau for all realistic df/p combinations.
describe('t-distribution root-cause fix: accurate resolution near p=0.5 for large df (round 3 remediation)', () => {
  // Ground-truth cross-check: the t-distribution's density at 0 is
  // Gamma((df+1)/2) / (sqrt(df*pi) * Gamma(df/2)), computable via the
  // existing logGamma function. Near t=0 the CDF is locally linear
  // (CDF(t) ~= 0.5 + density(0)*t), so t ~= (p-0.5)/density(0) is an
  // extremely accurate ground truth at the tiny deltas used here (higher-
  // order terms are cubic in t, i.e. ~1e-21 at these magnitudes).
  function densityAt0(df: number): number {
    return Math.exp(logGamma((df + 1) / 2) - logGamma(df / 2)) / Math.sqrt(df * Math.PI)
  }

  const dfValues = [1000, 10000, 100000, 500000, 1_000_000]
  const pDeltas = [1e-7, 5e-7]

  for (const df of dfValues) {
    for (const delta of pDeltas) {
      const p = 0.5 + delta

      it(`df=${df}, p=0.5+${delta}: resolves to an accurate root or throws explicitly (never a silent wrong answer)`, () => {
        let result: number
        try {
          result = tDistributionInverseCDF(p, df)
        } catch (err) {
          // An explicit throw is an acceptable outcome for this matrix —
          // it must just be a real Error, not a silent wrong number.
          expect(err).toBeInstanceOf(Error)
          return
        }

        const expected = delta / densityAt0(df)
        const relError = Math.abs((result - expected) / expected)
        // 1% relative tolerance is generous for a locally-linear
        // approximation at this scale, and still tightly catches the
        // pre-fix bug (which was wrong by ~30x-200,000x, and — as directly
        // reproduced against this exact df=1000/p=0.5000001 combination —
        // returned a bisection-bracket artifact (2000/2^23) sitting on a
        // CDF=0.5 exact plateau instead of the true root).
        expect(relError).toBeLessThan(0.01)

        // The returned root must also actually satisfy the CDF equation to
        // high precision — this is the assertion that would have caught
        // round 2's bug directly: CDF(2.384e-7, 1000) was exactly 0.5, not
        // 0.5000001, even though it passed the old 1e-6 point-tolerance gate.
        expect(tDistributionCDF(result, df)).toBeCloseTo(p, 9)
      })
    }
  }
})
