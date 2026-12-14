/**
 * N-gram pattern miner over tool call sequences.
 *
 * Slides a window of N=3,4,5,6 consecutive tool_name values across the event
 * stream and counts frequency across sessions.
 *
 * Performance target: 1000 sessions in <10s (pure JS, no heavy deps).
 *
 * Exports:
 *   minePatterns(events, opts) → PatternRow[]
 *   suggestTags(patterns)      → string[] (display-only, NEVER auto-applies)
 */

import type { TimelineEvent } from '../timeline/types.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface PatternOpts {
  top?: number
  session?: string
}

export interface PatternRow {
  pattern: string   // e.g. "Read→Edit→Bash"
  count: number     // total occurrences across all sessions
  sessions: number  // distinct sessions containing this pattern
}

// ---------------------------------------------------------------------------
// minePatterns
// ---------------------------------------------------------------------------
const N_VALUES = [3, 4, 5, 6] as const
const MAX_TOOLS_PER_SESSION = 5_000

export function minePatterns(events: TimelineEvent[], opts: PatternOpts): PatternRow[] {
  // Filter to specific session if requested
  const filtered = opts.session
    ? events.filter(e => e.sessionId === opts.session)
    : events

  // Group by session, keep only events with toolName
  // Clamp during push (defense-in-depth: post-grouping truncation loop below is redundant but kept)
  const sessionMap = new Map<string, string[]>()
  for (const e of filtered) {
    if (!e.toolName) continue
    const tools = sessionMap.get(e.sessionId)
    if (tools) {
      if (tools.length < MAX_TOOLS_PER_SESSION) tools.push(e.toolName)
    } else {
      sessionMap.set(e.sessionId, [e.toolName])
    }
  }

  // M2 — per-session tool cap (defense-in-depth: redundant with clamp-during-push above)
  for (const [sid, tools] of sessionMap) {
    if (tools.length > MAX_TOOLS_PER_SESSION) {
      process.stderr.write(`tokentracker: session ${sid} truncated to ${MAX_TOOLS_PER_SESSION} tool events for pattern mining\n`)
      sessionMap.set(sid, tools.slice(0, MAX_TOOLS_PER_SESSION))
    }
  }

  // Emit truncation notice when clamp-during-push silently limited a session
  // (the post-grouping loop above only fires if clamp didn't already cap it)
  for (const [sid, tools] of sessionMap) {
    if (tools.length === MAX_TOOLS_PER_SESSION) {
      // Check if original event stream had more events for this session
      const originalCount = filtered.filter(e => e.sessionId === sid && e.toolName).length
      if (originalCount > MAX_TOOLS_PER_SESSION) {
        process.stderr.write(`tokentracker: session ${sid} truncated to ${MAX_TOOLS_PER_SESSION} tool events for pattern mining\n`)
      }
    }
  }

  // Count pattern occurrences and distinct sessions
  const countMap = new Map<string, number>()
  const sessionSets = new Map<string, Set<string>>()

  for (const [sessId, tools] of sessionMap) {
    for (const n of N_VALUES) {
      if (tools.length < n) continue
      for (let i = 0; i <= tools.length - n; i++) {
        const pattern = tools.slice(i, i + n).join('→')
        countMap.set(pattern, (countMap.get(pattern) ?? 0) + 1)
        const set = sessionSets.get(pattern)
        if (set) {
          set.add(sessId)
        } else {
          sessionSets.set(pattern, new Set([sessId]))
        }
      }
    }
  }

  if (countMap.size === 0) return []

  // Build rows sorted by frequency descending
  let rows: PatternRow[] = [...countMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([pattern, count]) => ({
      pattern,
      count,
      sessions: sessionSets.get(pattern)?.size ?? 0,
    }))

  if (opts.top !== undefined && opts.top > 0) {
    rows = rows.slice(0, opts.top)
  }

  return rows
}

// ---------------------------------------------------------------------------
// suggestTags — returns display strings ONLY, never auto-applies tags
// ---------------------------------------------------------------------------

// Simple heuristic: map known tool sequences to a tag label
const TAG_HINTS: Array<[RegExp, string]> = [
  [/^Read→Edit→Bash/, 'code-edit'],
  [/^Grep→Read→Edit/, 'code-search-edit'],
  [/^Read→Edit→Read/, 'iterative-read'],
  [/^Bash→Read→Edit/, 'bash-then-edit'],
  [/^Bash→Bash/, 'bash-heavy'],
  [/^Read→Read/, 'research'],
  [/^Edit→Edit/, 'multi-edit'],
  [/Task|Agent/, 'subagent-workflow'],
  [/WebFetch|WebSearch/, 'web-research'],
  [/Write→Bash/, 'write-and-run'],
]

function guessTag(pattern: string): string {
  for (const [re, tag] of TAG_HINTS) {
    if (re.test(pattern)) return tag
  }
  // Fallback: use the first tool name lowercased
  const first = pattern.split('→')[0].toLowerCase()
  return first + '-workflow'
}

export function suggestTags(patterns: PatternRow[]): string[] {
  if (patterns.length === 0) return []
  const top = patterns.slice(0, 10)
  return top.map(p => {
    const tag = guessTag(p.pattern)
    return `Would you like to tag sessions matching [${p.pattern}] as "${tag}"? (y/n)`
  })
}
