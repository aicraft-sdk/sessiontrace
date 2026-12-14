// Per-workflow metrics, ported from tools/metrics-dashboard/server/collector.ts (computeWorkflowMetrics,
// computeJsonOnlyMetrics) with two deliberate hardenings: counters use own keys only (bump), and every event field
// is read through a string guard, so a log with a number where a name belongs is normalized instead of throwing.
// Output for well-formed logs is identical to the old collector (the parity spec proves it). Pure: events in,
// metrics out.
import type { EventRow, HostGuess, HostSource, WorkflowMetrics } from './types.js'

const CLEAN_DECISIONS = new Set(['CLEAN', 'APPROVE', 'PASS', 'PASS_INDEPENDENTLY_VERIFIED', 'COMPLETE'])
const ISSUES_DECISIONS = new Set(['CHANGES_REQUESTED', 'ISSUES_FOUND', 'REFUTED', 'FAIL'])
const VALID_HOSTS = new Set<HostGuess>(['claude-code', 'cursor'])

export interface WorkflowArtifactMinimal {
  workflow_type?: string
  created_at?: string
  updated_at?: string
}

/** A string field as itself; anything else (number, object, null, missing) as ''. */
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export function parseTs(value?: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/** The explicit `host` of the workflow_started event: the authoritative signal when present. */
export function detectExplicitHost(events: EventRow[]): HostGuess | null {
  for (const evt of events) {
    if (evt.event === 'workflow_started' && typeof evt.host === 'string' && VALID_HOSTS.has(evt.host as HostGuess)) {
      return evt.host as HostGuess
    }
  }
  return null
}

/**
 * Host of a workflow with an event log: explicit field first, else claude-code (before the field existed only
 * Claude Code wrote event logs).
 */
export function hostOfEventLog(events: EventRow[]): { hostGuess: HostGuess; hostSource: HostSource } {
  const explicit = detectExplicitHost(events)
  return { hostGuess: explicit ?? 'claude-code', hostSource: explicit ? 'explicit' : 'inferred' }
}

/** Host of an artifact-only workflow: cursor only when the project has the cursor-wf.json marker, else unknown. */
export function hostOfJsonOnly(hasCursorMarker: boolean): HostGuess {
  return hasCursorMarker ? 'cursor' : 'unknown'
}

const GUARDED_FIELDS = ['ts', 'event', 'phase', 'agent', 'decision'] as const

/** Events carrying a present, non-string value in a field the metrics read (null and missing are normal). */
export function countInvalidFields(events: EventRow[]): number {
  let n = 0
  for (const evt of events) {
    if (GUARDED_FIELDS.some((f) => evt[f] !== undefined && evt[f] !== null && typeof evt[f] !== 'string')) n += 1
  }
  return n
}

function normalizeAgent(name?: unknown): string {
  if (typeof name !== 'string' || !name) return 'unknown'
  const prefix = 'craftflow:'
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

/**
 * rec[key] += n over OWN properties only. An agent or phase named "constructor" must not read Object.prototype, and
 * "__proto__" must become a real key (defineProperty), not a prototype assignment that silently drops the count.
 * JSON.stringify and JSON.parse both keep such keys as own properties.
 */
export function bump(rec: Record<string, number>, key: string, n: number): void {
  const current = Object.hasOwn(rec, key) ? (Object.getOwnPropertyDescriptor(rec, key)?.value as number) : 0
  Object.defineProperty(rec, key, { value: current + n, enumerable: true, writable: true, configurable: true })
}

export function computeWorkflowMetrics(
  workflowUuid: string,
  project: string,
  pathSegments: string[],
  events: EventRow[],
  parseErrors: number,
  hostGuess: HostGuess,
  hostSource: HostSource,
): WorkflowMetrics {
  let startTs: Date | null = null
  let endTs: Date | null = null
  let workflowType = 'unknown'
  const agentInvocations: Record<string, number> = {}
  const decisionCounts: Record<string, number> = {}
  let remediationCount = 0
  let stopFailureCount = 0
  const pending = new Map<string, Date[]>()
  const phaseSeconds: Record<string, number> = {}

  for (const evt of events) {
    const ts = parseTs(evt.ts)
    const event = evt.event
    const phase = str(evt.phase) || 'unknown'
    const agent = normalizeAgent(evt.agent)
    const decision = str(evt.decision).trim().toUpperCase()
    const key = phase + '::' + agent

    if (event === 'workflow_started') {
      if (!startTs || (ts && ts < startTs)) startTs = ts
      if (str(evt.phase)) workflowType = str(evt.phase)
    } else if (event === 'workflow_completed' || event === 'memory_finalized') {
      if (ts && (!endTs || ts > endTs)) endTs = ts
    }

    if (event === 'agent_started') {
      bump(agentInvocations, agent, 1)
      if (ts) {
        const arr = pending.get(key) ?? []
        arr.push(ts)
        pending.set(key, arr)
      }
    } else if (event === 'agent_completed') {
      const arr = pending.get(key)
      if (ts && arr && arr.length > 0) {
        const started = arr.shift() as Date
        const delta = (ts.getTime() - started.getTime()) / 1000
        bump(phaseSeconds, phase, delta)
      }
    }

    if (event === 'remediation_created') remediationCount += 1
    if (event === 'stop_failure') stopFailureCount += 1

    if (decision) bump(decisionCounts, decision, 1)
  }

  let cleanPassCount = 0
  let issuesFoundCount = 0
  for (const d of Object.keys(decisionCounts)) {
    const n = decisionCounts[d] ?? 0
    if (CLEAN_DECISIONS.has(d)) cleanPassCount += n
    if (ISSUES_DECISIONS.has(d)) issuesFoundCount += n
  }
  const totalSignals = cleanPassCount + issuesFoundCount
  const reworkRate = totalSignals > 0 ? issuesFoundCount / totalSignals : null

  let durationSeconds: number | null = null
  if (startTs && endTs && endTs.getTime() >= startTs.getTime()) {
    durationSeconds = (endTs.getTime() - startTs.getTime()) / 1000
  }

  const agentInvocationTotal = Object.values(agentInvocations).reduce((a, b) => a + b, 0)

  return {
    workflowUuid,
    project,
    pathSegments,
    workflowType,
    startTs: startTs ? startTs.toISOString() : null,
    endTs: endTs ? endTs.toISOString() : null,
    durationSeconds,
    eventCount: events.length,
    parseErrors,
    agentInvocations,
    agentInvocationTotal,
    phaseSeconds,
    cleanPassCount,
    issuesFoundCount,
    reworkRate,
    remediationCount,
    stopFailureCount,
    hostGuess,
    hostSource,
    hasEventLog: true,
  }
}

export function computeJsonOnlyMetrics(
  workflowUuid: string,
  project: string,
  pathSegments: string[],
  artifact: WorkflowArtifactMinimal,
  hostGuess: HostGuess,
): WorkflowMetrics {
  const startTs = parseTs(artifact.created_at)
  const endTs = parseTs(artifact.updated_at)
  let durationSeconds: number | null = null
  if (startTs && endTs && endTs.getTime() >= startTs.getTime()) {
    durationSeconds = (endTs.getTime() - startTs.getTime()) / 1000
  }

  return {
    workflowUuid,
    project,
    pathSegments,
    workflowType: str(artifact.workflow_type) || 'unknown',
    startTs: startTs ? startTs.toISOString() : null,
    endTs: endTs ? endTs.toISOString() : null,
    durationSeconds,
    eventCount: 0,
    parseErrors: 0,
    agentInvocations: {},
    agentInvocationTotal: 0,
    phaseSeconds: {},
    cleanPassCount: 0,
    issuesFoundCount: 0,
    reworkRate: null,
    remediationCount: 0,
    stopFailureCount: 0,
    hostGuess,
    hostSource: 'inferred',
    hasEventLog: false,
  }
}
