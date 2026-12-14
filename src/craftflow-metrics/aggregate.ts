// Aggregation over collected workflows, ported from tools/metrics-dashboard/src/App.tsx (mean, median,
// aggregate, matchesFilter, distinctSegmentAt, maxDepth) plus the per-scope pieces the browser used to derive
// (host counts, project rows, folder-level options). Pure functions: the server runs them, the browser only renders.
import { bump } from './metrics.js'
import type { Aggregate, HostFilter, HostGuess, ProjectRow, WorkflowMetrics } from './types.js'

interface PathTagged {
  pathSegments: string[]
}

export function mean(values: number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((a, b) => a + b, 0) / values.length
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 0) return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
  return sorted[mid] ?? null
}

export function aggregate(rows: WorkflowMetrics[]): Aggregate {
  const durations: number[] = []
  const reworkRates: number[] = []
  const agentTotals: Record<string, number> = {}
  const phaseTotals: Record<string, number> = {}
  let totalRemediations = 0
  let totalStopFailures = 0
  let totalAgentInvocations = 0

  for (const row of rows) {
    if (row.durationSeconds !== null) durations.push(row.durationSeconds)
    if (row.reworkRate !== null) reworkRates.push(row.reworkRate)
    totalRemediations += row.remediationCount
    totalStopFailures += row.stopFailureCount
    totalAgentInvocations += row.agentInvocationTotal
    for (const agent of Object.keys(row.agentInvocations)) bump(agentTotals, agent, row.agentInvocations[agent] ?? 0)
    for (const phase of Object.keys(row.phaseSeconds)) bump(phaseTotals, phase, row.phaseSeconds[phase] ?? 0)
  }

  return {
    count: rows.length,
    totalDurationSeconds: durations.reduce((a, b) => a + b, 0),
    meanDurationSeconds: mean(durations),
    medianDurationSeconds: median(durations),
    meanReworkRate: mean(reworkRates),
    totalRemediations,
    totalStopFailures,
    totalAgentInvocations,
    agentTotals,
    phaseTotals,
  }
}

/** True when the row's path starts with every segment of the filter path (an empty filter matches all). */
export function matchesFilter(row: PathTagged, filterPath: string[]): boolean {
  for (let i = 0; i < filterPath.length; i++) {
    if (row.pathSegments[i] !== filterPath[i]) return false
  }
  return true
}

export function distinctSegmentAt(rows: PathTagged[], depth: number): string[] {
  const set = new Set<string>()
  for (const row of rows) {
    const seg = row.pathSegments[depth]
    if (seg !== undefined) set.add(seg)
  }
  return [...set].sort()
}

export function maxDepth(rows: PathTagged[]): number {
  let max = 0
  for (const row of rows) {
    if (row.pathSegments.length > max) max = row.pathSegments.length
  }
  return max
}

export function hostCounts(rows: WorkflowMetrics[]): Record<HostGuess, number> {
  const counts: Record<HostGuess, number> = { 'claude-code': 0, cursor: 0, unknown: 0 }
  for (const row of rows) counts[row.hostGuess] += 1
  return counts
}

/** One aggregate per project, most workflows first (ties by name, so the order is stable). */
export function projectRows(rows: WorkflowMetrics[]): ProjectRow[] {
  const groups = new Map<string, WorkflowMetrics[]>()
  for (const row of rows) {
    const arr = groups.get(row.project) ?? []
    arr.push(row)
    groups.set(row.project, arr)
  }
  return [...groups.entries()]
    .map(([project, group]) => ({ project, aggregate: aggregate(group) }))
    .sort((a, b) => b.aggregate.count - a.aggregate.count || (a.project < b.project ? -1 : a.project > b.project ? 1 : 0))
}

/**
 * The options of each folder-level select: level n lists the distinct n-th segments of the workflows that match
 * the first n segments of the chosen path. Computed over all workflows, not the host-filtered ones.
 */
export function levels(all: WorkflowMetrics[], filterPath: string[]): string[][] {
  const out: string[][] = []
  const depth = maxDepth(all)
  for (let level = 0; level < depth; level++) {
    const prefix = filterPath.slice(0, level)
    out.push(distinctSegmentAt(all.filter((row) => matchesFilter(row, prefix)), level))
  }
  return out
}

/** The path filter, then the host filter. Only already-collected rows are filtered: nothing here touches the disk. */
export function filterWorkflows(
  all: WorkflowMetrics[],
  filterPath: string[],
  host: HostFilter,
): { pathFiltered: WorkflowMetrics[]; filtered: WorkflowMetrics[] } {
  const pathFiltered = all.filter((row) => matchesFilter(row, filterPath))
  return { pathFiltered, filtered: pathFiltered.filter((row) => host === 'all' || row.hostGuess === host) }
}
