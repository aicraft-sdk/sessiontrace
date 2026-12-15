// Estimated costs (ParsedApiCall.costIsEstimated) summed up the summary tree. Its own module so specs that mock the
// Claude parser keep the real helper.

/** `{ estimatedCostUSD }` summed over sessions or projects, or nothing when none of it is estimated. */
export function estimatedOf(items: Array<{ estimatedCostUSD?: number }>): { estimatedCostUSD?: number } {
  const sum = items.reduce((s, x) => s + (x.estimatedCostUSD ?? 0), 0)
  return sum > 0 ? { estimatedCostUSD: sum } : {}
}
