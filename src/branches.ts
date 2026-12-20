import type { ProjectSummary } from './types.js'
export { prNumbersIn } from './pr-signals.js'

// Spend per git branch. Claude Code writes the branch on every transcript line, so each call knows the branch it
// ran on. A call without one inherits the last branch seen in its session. A session that never recorded a
// branch (every other provider today) is not put in a row; it is counted under `unattributed` so the rows
// are never padded with a guessed "unknown" bucket.
//
// A session that switches branches counts each turn's cost toward the branch active at that moment, so the
// rows add up to the attributed total and `sessions` must not be summed across rows.

export type BranchRow = {
  project: string
  branch: string
  costUSD: number
  estimatedCostUSD: number
  calls: number
  sessions: number
  firstTimestamp: string
  lastTimestamp: string
  /** `gh pr create` commands the agent ran on this branch. */
  prsOpened: number
  /** PR numbers the agent worked with on this branch (`gh pr view|checkout|merge|...`, or a /pull/N link). */
  prNumbers: number[]
}

export type BranchReport = {
  rows: BranchRow[]
  attributedCostUSD: number
  unattributed: { costUSD: number; sessions: number }
}

export function aggregateByBranch(projects: ProjectSummary[]): BranchReport {
  const rows = new Map<string, BranchRow & { sessionIds: Set<string>; prs: Set<number> }>()
  const unattributed = { costUSD: 0, sessions: 0 }
  let attributedCostUSD = 0

  for (const project of projects) {
    for (const session of project.sessions) {
      const calls = session.turns
        .flatMap(t => t.assistantCalls)
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      if (!calls.some(c => c.gitBranch)) {
        if (session.totalCostUSD > 0) {
          unattributed.costUSD += session.totalCostUSD
          unattributed.sessions++
        }
        continue
      }
      let current = ''
      // Calls before the first recorded branch have no branch to inherit; they wait for the first one seen.
      const leading: typeof calls = []
      const place = (call: (typeof calls)[number], branch: string): void => {
        const key = `${project.project}\u0000${branch}`
        let row = rows.get(key)
        if (!row) {
          row = {
            project: project.project, branch, costUSD: 0, estimatedCostUSD: 0, calls: 0, sessions: 0,
            firstTimestamp: call.timestamp, lastTimestamp: call.timestamp, prsOpened: 0, prNumbers: [],
            sessionIds: new Set(), prs: new Set(),
          }
          rows.set(key, row)
        }
        row.costUSD += call.costUSD
        if (call.costIsEstimated) row.estimatedCostUSD += call.costUSD
        row.calls++
        row.sessionIds.add(session.sessionId)
        if (call.timestamp && (!row.firstTimestamp || call.timestamp < row.firstTimestamp)) row.firstTimestamp = call.timestamp
        if (call.timestamp > row.lastTimestamp) row.lastTimestamp = call.timestamp
        row.prsOpened += call.prWork?.created ?? 0
        for (const n of call.prWork?.numbers ?? []) row.prs.add(n)
        attributedCostUSD += call.costUSD
      }
      for (const call of calls) {
        if (call.gitBranch) {
          current = call.gitBranch
          for (const early of leading.splice(0)) place(early, current)
        }
        if (!current) leading.push(call)
        else place(call, current)
      }
    }
  }

  const out = [...rows.values()].map(({ sessionIds, prs, ...row }) => ({
    ...row, sessions: sessionIds.size, prNumbers: [...prs].sort((a, b) => a - b),
  }))
  out.sort((a, b) => b.costUSD - a.costUSD)
  return { rows: out, attributedCostUSD, unattributed }
}
