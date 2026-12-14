// Hand-implemented Student's t-distribution CDF and inverse-CDF. No runtime
// dependency on a stats package — zero-new-dependency project convention.
// Standard numerical-recipes-style algorithms:
//   1. logGamma: Lanczos approximation to ln(Gamma(x)).
//   2. regularizedIncompleteBetaXY: continued-fraction evaluation (Lentz's
//      method) of I_x(a, b), used directly by the t-distribution CDF closed
//      form. Takes x and y=1-x as independent inputs (cancellation-free)
//      rather than deriving y via subtraction — see the function-level
//      comment for why that distinction matters near x/y ~= 1.
//   3. tDistributionCDF: P(T <= t) via I_x(df/2, 1/2), x = df/(df+t^2).
//   4. tDistributionInverseCDF: bisection over tDistributionCDF (monotonic,
//      so bisection is simple, robust, and needs no separate closed-form
//      quantile function).

const LANCZOS_G = 7
const LANCZOS_COEFFICIENTS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
]

export function logGamma(x: number): number {
  // Gamma(x) has poles at x = 0, -1, -2, ... and is undefined for x <= 0 in
  // general. Guard here so callers fail loudly instead of getting silently
  // wrong finite/NaN/Infinity results from the reflection formula below.
  if (!(x > 0)) throw new Error(`logGamma: x must be positive (Gamma function pole/undefined for x <= 0), got ${x}`)
  if (x < 0.5) {
    // Reflection formula for x < 0.5.
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x)
  }
  const xx = x - 1
  let a = LANCZOS_COEFFICIENTS[0]!
  const t = xx + LANCZOS_G + 0.5
  for (let i = 1; i < LANCZOS_G + 2; i++) a += LANCZOS_COEFFICIENTS[i]! / (xx + i)
  return 0.5 * Math.log(2 * Math.PI) + (xx + 0.5) * Math.log(t) - t + Math.log(a)
}

const BETACF_MAX_ITERATIONS = 200
const BETACF_EPSILON = 1e-12
const BETACF_TINY = 1e-30

// Continued-fraction part of the regularized incomplete beta function.
function betaContinuedFraction(x: number, a: number, b: number): number {
  const qab = a + b
  const qap = a + 1
  const qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap
  if (Math.abs(d) < BETACF_TINY) d = BETACF_TINY
  d = 1 / d
  let h = d
  let converged = false
  for (let m = 1; m <= BETACF_MAX_ITERATIONS; m++) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < BETACF_TINY) d = BETACF_TINY
    c = 1 + aa / c
    if (Math.abs(c) < BETACF_TINY) c = BETACF_TINY
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d
    if (Math.abs(d) < BETACF_TINY) d = BETACF_TINY
    c = 1 + aa / c
    if (Math.abs(c) < BETACF_TINY) c = BETACF_TINY
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < BETACF_EPSILON) {
      converged = true
      break
    }
  }
  // Matches Numerical Recipes' own reference behavior: a continued fraction
  // that never converges must signal failure, not silently return the
  // partial, non-converged sum after exhausting the iteration budget.
  if (!converged) {
    throw new Error(
      `betaContinuedFraction: failed to converge after ${BETACF_MAX_ITERATIONS} iterations (x=${x}, a=${a}, b=${b})`,
    )
  }
  return h
}

// Cancellation-safe core of the regularized incomplete beta function. Takes
// BOTH x and y=1-x as independent inputs rather than deriving y from x via
// subtraction internally. This matters because a caller (tDistributionCDF)
// can sometimes compute y directly, cancellation-free, even when x itself
// has already lost precision by rounding to exactly 0 or 1 — see the
// root-cause note on tDistributionCDF below for why this is required, not
// just a micro-optimization.
export function regularizedIncompleteBetaXY(x: number, y: number, a: number, b: number): number {
  if (x <= 0) return 0
  if (y <= 0) return 1
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(y))
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(x, a, b)) / a
  }
  return 1 - (bt * betaContinuedFraction(y, b, a)) / b
}

// Coarse sanity ceiling — NOT the fix for the silent-wrong-answer bug near
// t=0 (round 2 incorrectly believed a single df ceiling could close that
// gap; it could not, because the defect depends on BOTH df and how close p
// is to 0.5, not df alone — confirmed independently by a code-reviewer, a
// silent-failure-hunter, and reproduction against df as low as ~600). The
// actual fix is in tDistributionCDF below: computing 1-x directly instead
// of deriving it via subtraction. This ceiling remains only as a backstop
// against pathologically large df values this module's test suite has not
// exercised. This module's realistic operating range (Welch-Satterthwaite
// df derived from holdout session counts) is tens to low thousands, so this
// ceiling is generous headroom, not a tight fit.
const MAX_SUPPORTED_DF = 1_000_000

// Shared df guard for both tDistributionCDF and tDistributionInverseCDF.
// df must be a finite positive number — NaN/Infinity/0/negative values would
// otherwise silently propagate into regularizedIncompleteBetaXY and produce
// plausible-looking but wrong (or boundary-clamped) results.
function assertValidDf(df: number): void {
  if (!(Number.isFinite(df) && df > 0)) {
    throw new Error(`invalid degrees of freedom: df must be a finite positive number, got ${df}`)
  }
  if (!(df / 2 > 0)) {
    // df is finite and positive per the check above, but so small that
    // halving it underflows to exactly 0 (e.g. df=Number.MIN_VALUE) — that
    // 0 would otherwise reach logGamma's own `x > 0` pole guard and throw
    // referencing its internal `x` parameter, which is a confusing message
    // for a caller who only ever passed `df`.
    throw new Error(
      `invalid degrees of freedom: df=${df} is too small — df/2 underflows to zero, which is an invalid (pole) argument to the Gamma function`,
    )
  }
  if (df > MAX_SUPPORTED_DF) {
    throw new Error(
      `invalid degrees of freedom: df=${df} exceeds the maximum supported value of ${MAX_SUPPORTED_DF} (larger df cannot be verified against a strictly-monotonic CDF near t=0 due to floating-point rounding in regularizedIncompleteBetaXY)`,
    )
  }
}

export function tDistributionCDF(t: number, df: number): number {
  assertValidDf(df)
  const t2 = t * t
  const denom = df + t2
  const x = df / denom
  // Root cause of the round-1/round-2 silent-wrong-answer bug: computing
  // y = 1-x by SUBTRACTING from the already-rounded x above loses
  // precision catastrophically as t approaches 0 (x rounds to exactly 1.0
  // in floating point long before the true mathematical x actually reaches
  // 1 — the gap grows with df). That collapsed y then fed a flat,
  // exactly-0.5 CDF plateau around t=0 whose width grew with df, which
  // tDistributionInverseCDF's point-tolerance check could not detect.
  //
  // Fix: compute y = t*t/(df+t*t) DIRECTLY (same two operands, no
  // subtraction), which stays accurate down to the true magnitude of t
  // relative to df instead of the ~1e-16 relative precision of doubles
  // near 1.0. `Number.isFinite` guards the t*t overflow edge case (t so
  // large that t*t is Infinity, making y = Infinity/Infinity = NaN even
  // though the true y is 1).
  const y = Number.isFinite(t2) ? t2 / denom : 1
  if (t !== 0 && y === 0) {
    // y underflowed to exactly 0 (denormal-min territory, ~1e-320) even
    // though t is not exactly 0 — this implementation cannot distinguish
    // this t from t=0 at this df. Throw rather than silently treating it
    // as CDF=0.5, matching this module's "loud failure over silent wrong
    // answer" convention used elsewhere (assertValidDf, betaContinuedFraction).
    throw new Error(
      `tDistributionCDF: cannot resolve t=${t} for df=${df} — |t| underflows to indistinguishable-from-zero at this df`,
    )
  }
  const ib = regularizedIncompleteBetaXY(x, y, df / 2, 0.5)
  return t >= 0 ? 1 - 0.5 * ib : 0.5 * ib
}

// Bisection bracket. Wide enough for the p/df ranges this module is used
// for (LOW_DATA_THRESHOLD-scale sample counts), but not infinite — see the
// post-convergence check below for what happens when it isn't wide enough.
const BISECTION_BRACKET = 1000
const INVERSE_CDF_TOLERANCE = 1e-6

// Bisection: tDistributionCDF is strictly monotonic increasing in t, so a
// simple bisection search over a wide-enough bracket converges reliably
// without needing a separate closed-form quantile approximation.
export function tDistributionInverseCDF(p: number, df: number): number {
  assertValidDf(df)
  // `!(p > 0 && p < 1)` (not `p <= 0 || p >= 1`) so that p=NaN also throws —
  // NaN <= 0 and NaN >= 1 are both false in JS, so a bare range check would
  // silently let NaN through. `typeof p !== 'number'` additionally guards
  // against numeric-string coercion (e.g. '0.5' > 0 and '0.5' < 1 both
  // evaluate true via JS relational-operator coercion, so the range check
  // alone would silently accept a string).
  if (typeof p !== 'number' || !(p > 0 && p < 1)) {
    // String(p), not JSON.stringify(p) — JSON.stringify(NaN) and
    // JSON.stringify(Infinity) both render as the string "null", which is
    // confusing in an error message that should say NaN/Infinity.
    throw new Error(`tDistributionInverseCDF: p must be a number in (0, 1), got ${String(p)}`)
  }
  let lo = -BISECTION_BRACKET
  let hi = BISECTION_BRACKET
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2
    if (tDistributionCDF(mid, df) < p) lo = mid
    else hi = mid
  }
  const result = (lo + hi) / 2
  // If the true critical value lies outside the bracket, bisection silently
  // clamps to the boundary instead of converging — verify the result
  // actually satisfies the target p rather than trusting the clamp.
  if (Math.abs(tDistributionCDF(result, df) - p) >= INVERSE_CDF_TOLERANCE) {
    throw new Error(
      `tDistributionInverseCDF: failed to converge for p=${p}, df=${df} (bisection bracket [-${BISECTION_BRACKET}, ${BISECTION_BRACKET}] insufficient)`,
    )
  }
  return result
}
