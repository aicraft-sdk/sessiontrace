/**
 * Subagent ROI heuristic for Phase 10.
 *
 * For each Task/Agent tool spawn, computes:
 *  - costUSD: sum of child event costs from costMap
 *  - durationMs: span from first to last child event timestamp
 *  - toolCalls: count of PreToolUse child events
 *  - depth: number of '/subagents/' segments in the spawn's agentId
 *  - outcomeUsed: heuristic — does parent's next event overlap subagent's last output?
 *
 * Returns top-10 rows sorted by costUSD descending.
 */

import type { TimelineEvent } from '../timeline/types.js'

// Minimum snippet length to prevent false-positive outcomeUsed on trivial outputs
// like "OK", "true", "null", "1". Short strings appear everywhere coincidentally.
const MIN_SNIPPET_LEN = 20

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SubagentRoiRow = {
  taskNodeId: string
  sessionId: string
  label: string       // truncated tool_input or 'Task #N'
  costUSD: number
  durationMs: number
  toolCalls: number
  depth: number       // count of '/subagents/' segments in spawn's agentId
  outcomeUsed: boolean
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Count occurrences of a fixed string in a target string. */
function countOccurrences(target: string, substr: string): number {
  if (!target || !substr) return 0
  let count = 0
  let pos = 0
  while ((pos = target.indexOf(substr, pos)) !== -1) {
    count++
    pos += substr.length
  }
  return count
}

/** Derive the subagent agentId prefix from a spawn's agentId + toolUseId.
 *  The subagent agentId is: <spawnAgentId>/subagents/<...>
 *  We match child events where agentId starts with this prefix.
 */
function subagentPrefix(spawnAgentId: string): string {
  return (spawnAgentId || '') + '/subagents/'
}

/** Truncate tool_input string to a human-readable label (≤30 chars). */
function deriveLabel(toolInput: string | undefined, index: number): string {
  if (!toolInput) return `Task #${index + 1}`
  try {
    const parsed = JSON.parse(toolInput) as unknown
    if (typeof parsed === 'object' && parsed !== null && 'prompt' in parsed) {
      const p = (parsed as { prompt: unknown }).prompt
      if (typeof p === 'string') return p.slice(0, 30)
    }
    return toolInput.slice(0, 30)
  } catch {
    return toolInput.slice(0, 30)
  }
}

// ---------------------------------------------------------------------------
// computeSubagentRoi — pure exported function
// ---------------------------------------------------------------------------

/**
 * Compute ROI rows for all Task/Agent spawns found in the event stream.
 *
 * @param events   Timeline events (from queryEvents or test fixtures).
 * @param costMap  Map from toolUseId → costUSD (from attributeCosts).
 * @returns Top-10 rows sorted by costUSD descending.
 */
export function computeSubagentRoi(
  events: TimelineEvent[],
  costMap: Map<string, number>,
): SubagentRoiRow[] {
  if (events.length === 0) return []

  // Sort chronologically (ascending) for stable traversal
  const sorted = events.slice().sort((a, b) => (a.ts || '').localeCompare(b.ts || ''))

  // Find all Task/Agent spawn events (PreToolUse)
  const spawnEvents = sorted.filter(
    (e) =>
      e.hookType === 'PreToolUse' &&
      (e.toolName === 'Task' || e.toolName === 'Agent') &&
      e.toolUseId,
  )

  if (spawnEvents.length === 0) return []

  const rows: SubagentRoiRow[] = []

  for (let i = 0; i < spawnEvents.length; i++) {
    const spawn = spawnEvents[i]!
    const spawnAgentId = spawn.agentId ?? ''
    const prefix = subagentPrefix(spawnAgentId)

    // Find the NEXT spawn from the same parent (to bound the time window)
    const nextSiblingSpawn = spawnEvents.find(
      (e, idx) => idx > i && e.agentId === spawnAgentId && e.sessionId === spawn.sessionId && e.ts > spawn.ts,
    )
    const windowEnd = nextSiblingSpawn ? nextSiblingSpawn.ts : null

    // Gather child events: events where agentId starts with prefix,
    // ts > spawn.ts, and ts < windowEnd (if bounded)
    const children = sorted.filter((e) => {
      if (e.sessionId !== spawn.sessionId) return false
      if (!(e.agentId ?? '').startsWith(prefix)) return false
      if (e.ts <= spawn.ts) return false
      if (windowEnd && e.ts >= windowEnd) return false
      return true
    })

    // costUSD: sum costMap entries for unique toolUseIds among child events
    let costUSD = 0
    const seenChildIds = new Set<string>()
    for (const child of children) {
      if (child.toolUseId && !seenChildIds.has(child.toolUseId)) {
        seenChildIds.add(child.toolUseId)
        costUSD += costMap.get(child.toolUseId) ?? 0
      }
    }

    // durationMs: max(ts) - min(ts) of child events
    let durationMs = 0
    if (children.length > 1) {
      const timestamps = children.map((e) => new Date(e.ts).getTime()).filter(Number.isFinite)
      if (timestamps.length > 1) {
        durationMs = Math.max(...timestamps) - Math.min(...timestamps)
      }
    }

    // toolCalls: number of PreToolUse events in children
    const toolCalls = children.filter((e) => e.hookType === 'PreToolUse').length

    // depth: count '/subagents/' in spawn's agentId
    const depth = countOccurrences(spawnAgentId, '/subagents/')

    // outcomeUsed heuristic:
    // Find the parent's NEXT PreToolUse or PostToolUse event after the spawn
    // (same sessionId, same agentId as spawn's agentId, ts > spawn.ts)
    let outcomeUsed = false

    const nextParentEvent = sorted.find(
      (e) =>
        e.sessionId === spawn.sessionId &&
        e.agentId === spawnAgentId &&
        e.hookType === 'PreToolUse' &&
        e.ts > spawn.ts,
    )

    if (nextParentEvent) {
      // Find the last PostToolUse event in children for the subagent's last output
      const childPostEvents = children.filter((e) => e.hookType === 'PostToolUse')
      const lastChildOutput = childPostEvents.length > 0
        ? (childPostEvents[childPostEvents.length - 1]?.toolOutput ?? '')
        : ''

      if (lastChildOutput) {
        const snippet = lastChildOutput.slice(0, 200)
        const parentInputStr = nextParentEvent.toolInput ?? nextParentEvent.toolOutput ?? ''
        if (snippet.length >= MIN_SNIPPET_LEN && parentInputStr.includes(snippet)) {
          outcomeUsed = true
        }
      }
    }

    const label = deriveLabel(spawn.toolInput, i)

    rows.push({
      taskNodeId: spawn.toolUseId!,
      sessionId: spawn.sessionId,
      label,
      costUSD,
      durationMs,
      toolCalls,
      depth,
      outcomeUsed,
    })
  }

  // Sort by costUSD descending and return top 10
  rows.sort((a, b) => b.costUSD - a.costUSD)
  return rows.slice(0, 10)
}
