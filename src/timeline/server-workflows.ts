// GET /api/workflows.json?period=today|week|30days|month|all&provider=all|claude|cursor
// Subagent, skill and slash-command counts from Claude Code transcripts (src/workflows/metrics.ts). Other providers
// have no such calls yet: their filter answers an empty result with a note. Results are kept 60 s per period.
import type { IncomingMessage, ServerResponse } from 'http'
import { getDateRange, type Period } from '../commands/_shared.js'
import { collectWorkflowMetrics, type WorkflowMetrics } from '../workflows/metrics.js'

const PERIODS: ReadonlySet<string> = new Set(['today', 'week', '30days', 'month', 'all'])
const TTL_MS = 60_000
const memo = new Map<string, { at: number; value: Promise<WorkflowMetrics> }>()

export interface WorkflowsPayload extends WorkflowMetrics {
  period: string
  provider: string
  /** Set when the provider filter has no workflow data to offer. */
  note?: string
}

const EMPTY: WorkflowMetrics = {
  sessions: { total: 0, withSubagents: 0, withSkills: 0, withCommands: 0 },
  totals: { subagents: 0, skills: 0, commands: 0 },
  subagents: [], skills: [], commands: [], projects: [],
}

export function resetWorkflowsMemoForTest(): void { memo.clear() }

export async function handleWorkflows(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  send: (res: ServerResponse, status: number, body: unknown) => void,
  collect: (period: Period) => Promise<WorkflowMetrics> = (p) => collectWorkflowMetrics(getDateRange(p).range),
  now: () => number = Date.now,
): Promise<boolean> {
  if (url.pathname !== '/api/workflows.json') return false
  if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, { error: 'method not allowed' }); return true }
  const period = (url.searchParams.get('period') ?? 'week').toLowerCase()
  const provider = (url.searchParams.get('provider') ?? 'all').toLowerCase()
  if (!PERIODS.has(period)) { send(res, 400, { error: `period must be one of ${[...PERIODS].join(', ')}; got "${period}"` }); return true }
  if (provider !== 'all' && provider !== 'claude') {
    send(res, 200, { ...EMPTY, period, provider, note: 'Subagent, skill and command counts come from Claude Code transcripts; other tools do not record them yet.' })
    return true
  }
  let hit = memo.get(period)
  if (!hit || now() - hit.at > TTL_MS) {
    hit = { at: now(), value: collect(period as Period) }
    memo.set(period, hit)
    hit.value.catch(() => { if (memo.get(period) === hit) memo.delete(period) })
  }
  try {
    send(res, 200, { ...(await hit.value), period, provider })
  } catch (err) {
    console.error('[workflows] request failed:', err)
    send(res, 500, { error: 'workflow metrics unavailable' })
  }
  return true
}
