// Pure statistics module for the `holdout` command. Zero dependencies —
// only imports from ./t-distribution.js (also zero-dependency). Every
// function here is pure (no I/O, no DB access) so it is directly testable
// with hand-built arrays.
import { tDistributionCDF, tDistributionInverseCDF } from './t-distribution.js'

export type WindowStats = { n: number; mean: number; stddev: number }

export function describeWindow(totals: number[]): WindowStats {
  // Match this module's established convention (t-distribution.ts): throw
  // loudly on invalid input rather than silently propagating NaN/Infinity
  // through mean/stddev computation.
  for (let i = 0; i < totals.length; i++) {
    const value = totals[i]!
    if (!Number.isFinite(value)) {
      throw new Error(`describeWindow: totals[${i}] is not a finite number, got ${value}`)
    }
  }
  const n = totals.length
  if (n === 0) return { n: 0, mean: 0, stddev: 0 }
  const mean = totals.reduce((a, b) => a + b, 0) / n
  if (n === 1) return { n: 1, mean, stddev: 0 }
  const variance = totals.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)
  return { n, mean, stddev: Math.sqrt(variance) }
}

// Welch's t-test requires a defined sample variance in both windows, which
// needs n >= 2. This is a hard mathematical floor, distinct from
// LOW_DATA_THRESHOLD (20), which is a display-layer "low confidence" label
// applied by holdout/index.ts on top of a still-computed result — see
// Durable Decision 3 in the plan for the full reconciliation.
const MIN_SAMPLE_SIZE = 2

export type WelchResult =
  | { insufficientData: true; reason: string }
  | {
      insufficientData: false
      meanDiff: number
      ci95: [number, number]
      tStat: number
      df: number
      pValue: number
    }

export function welchTTest(control: WindowStats, treatment: WindowStats): WelchResult {
  if (control.n < MIN_SAMPLE_SIZE || treatment.n < MIN_SAMPLE_SIZE) {
    return {
      insufficientData: true,
      reason: `Need at least ${MIN_SAMPLE_SIZE} sessions in both windows (control n=${control.n}, treatment n=${treatment.n}).`,
    }
  }
  const v1 = control.stddev ** 2 / control.n
  const v2 = treatment.stddev ** 2 / treatment.n
  const se = Math.sqrt(v1 + v2)
  const meanDiff = control.mean - treatment.mean // positive = treatment used fewer tokens (measured savings)

  // Tolerance, not exact equality: se is a computed floating-point value, so
  // "zero variance in both windows" can present as noise near (but not
  // exactly at) 0 — e.g. describeWindow([0.1, 0.1, 0.1]).stddev ~= 1.7e-17
  // from mean-division rounding, not exactly 0. An exact `se === 0` check
  // misses this and lets se act as a near-zero divisor, producing a
  // spuriously "infinitely certain" tStat (~1e15 magnitude) with a pValue
  // that silently rounds to 0. Scale the tolerance by the input magnitude
  // since se's own floating-point noise floor scales with it.
  const seFloor = Number.EPSILON * Math.max(Math.abs(control.mean), Math.abs(treatment.mean), 1)
  if (se < seFloor) {
    // Zero (or floating-point-noise-indistinguishable-from-zero) variance in
    // both windows. The t-statistic is undefined (0/0) — report the exact
    // point difference with a zero-width CI instead of dividing by a
    // near-zero se or fabricating a spuriously precise p-value.
    return {
      insufficientData: false,
      meanDiff,
      ci95: [meanDiff, meanDiff],
      tStat: meanDiff === 0 ? 0 : Infinity,
      df: control.n + treatment.n - 2,
      pValue: meanDiff === 0 ? 1 : 0,
    }
  }

  const tStat = meanDiff / se
  const df =
    (v1 + v2) ** 2 / (v1 ** 2 / (control.n - 1) + v2 ** 2 / (treatment.n - 1))
  // tDistributionInverseCDF/tDistributionCDF (t-distribution.ts) throw if df
  // exceeds MAX_SUPPORTED_DF (1,000,000) — mathematically unreachable at this
  // module's realistic operating range (tens to low thousands of sessions),
  // but that throw contract is inherited here; a future caller (e.g.
  // holdout/index.ts) should consider whether it needs its own try/catch for
  // user-facing error messaging.
  const tCrit = tDistributionInverseCDF(0.975, df)
  const margin = tCrit * se
  // Inherits the same MAX_SUPPORTED_DF throw contract as above.
  const pValue = 2 * (1 - tDistributionCDF(Math.abs(tStat), df))

  return {
    insufficientData: false,
    meanDiff,
    ci95: [meanDiff - margin, meanDiff + margin],
    tStat,
    df,
    pValue,
  }
}
