// Types of the Craftflow workflow metrics view (SPEC-0028 FR-015), ported from
// tools/metrics-dashboard/server/collector.ts and src/App.tsx.
import type { StatId } from './excludes.js'

export interface EventRow {
  ts?: string
  wf?: string
  event?: string
  phase?: string
  agent?: string
  decision?: string
  reason?: string
  host?: string
  [key: string]: unknown
}

export type HostGuess = 'claude-code' | 'cursor' | 'unknown'
export type HostSource = 'explicit' | 'inferred'
export type HostFilter = 'all' | HostGuess

export const HOST_FILTERS: readonly HostFilter[] = ['all', 'claude-code', 'cursor', 'unknown']

export interface WorkflowMetrics {
  workflowUuid: string
  /** Project path relative to its scan root, posix-style ('.' for the root itself). */
  project: string
  pathSegments: string[]
  workflowType: string
  startTs: string | null
  endTs: string | null
  durationSeconds: number | null
  eventCount: number
  parseErrors: number
  agentInvocations: Record<string, number>
  agentInvocationTotal: number
  phaseSeconds: Record<string, number>
  cleanPassCount: number
  issuesFoundCount: number
  reworkRate: number | null
  remediationCount: number
  stopFailureCount: number
  hostGuess: HostGuess
  hostSource: HostSource
  hasEventLog: boolean
}

export type TruncationReason = 'directories' | 'time' | 'bytes' | 'aborted'

/**
 * What the collection could not read or deliberately left out. One bad root, directory or file never fails the
 * whole collection; each case lands in exactly one bucket.
 */
export interface CollectDiagnostics {
  /** Directories (root-relative, or the root itself) that could not be listed. */
  unreadableDirs: string[]
  /** Workflow files left out: over the size cap, not a regular file (link, FIFO), or unreadable. */
  skippedFiles: string[]
  /** Files whose content the metrics could not use as is: bad artifact JSON, or events with non-text fields (normalized). */
  invalidContent: string[]
  /** Projects whose workflows directory resolves outside the root (security skip: a link out of the tree). */
  outsideRoot: string[]
  /** Directories the walk was not allowed to look into (permission denied), counted only. */
  inaccessibleDirs: number
  /** Symlinked directories that were not walked, counted only. */
  linkedDirs: number
  /** Projects skipped because their workflows directory is the same real directory as one already collected. */
  duplicateWorkflowDirs: number
  /** Exclude entries that matched no directory of the walk (empty when the collection was truncated). */
  unmatchedExcludes: string[]
  dirsVisited: number
  /** Set when a budget stopped the collection early: what is returned is what was collected so far. */
  truncated: { reason: TruncationReason } | null
}

export interface CollectResult {
  generatedAt: string
  scanRoots: string[]
  /** The first root (single-root runs: the only one); kept for parity with the old collector. */
  scanRoot: string
  excludedPaths: string[]
  projectsScanned: string[]
  projectCursorMarkers: string[]
  workflows: WorkflowMetrics[]
  diagnostics: CollectDiagnostics
}

export interface CollectOptions {
  scanRoots: string[]
  /** Absolute directories the walk never enters (see excludes.ts for what counts as the same directory). */
  exclude: string[]
  /** Directory levels below a root the walk may descend (default 8; 0 = the root only). */
  maxDepth?: number
  /** Label even a single root by its folder name (discovered roots), so a project is never "." there. */
  disambiguate?: boolean
  /** Most directories the walk may visit (default DEFAULT_MAX_DIRS). */
  maxDirs?: number
  /** Longest the collection may run, in ms (default DEFAULT_MAX_MS). */
  maxMs?: number
  /** Most workflow-file bytes read in total (default DEFAULT_MAX_BYTES). */
  maxBytes?: number
  /** Clock for the time budget (specs inject a fake one). */
  now?: () => number
  /** Case-insensitive volume? Probed per root when absent (specs inject it). */
  caseInsensitive?: boolean
  /** File identity (dev, ino) of a path, for matching excludes by identity; specs inject one. */
  statId?: StatId
  /** Stops the collection (reason 'aborted') when it fires, e.g. on the route's timeout. */
  signal?: AbortSignal
}

export interface Aggregate {
  count: number
  totalDurationSeconds: number
  meanDurationSeconds: number | null
  medianDurationSeconds: number | null
  meanReworkRate: number | null
  totalRemediations: number
  totalStopFailures: number
  totalAgentInvocations: number
  agentTotals: Record<string, number>
  phaseTotals: Record<string, number>
}

export interface ProjectRow {
  project: string
  aggregate: Aggregate
}
