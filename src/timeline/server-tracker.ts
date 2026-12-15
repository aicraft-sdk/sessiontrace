// Helpers extracted from server.ts to keep that file under the 500-LOC cap.
// Phase 3 will add /api/hooks/* endpoints; pre-extracting these helpers
// leaves room without breaching the cap immediately.
import { loadPricing } from '../models.js'
import { parseAllSessions, filterProjectsByName } from '../parser.js'
import { isCursorLoading } from '../parser/providers.js'
import { getDateRange, buildJsonReport, type Period } from '../commands/_shared.js'
import { getCursorDiagnostics, getCursorParseFailure } from '../providers/cursor.js'

/**
 * Why Cursor data may be missing, for the page's banner: `loading` while its first parse runs in the
 * background (the other providers were answered without it), the last parse failure (parse-failed, busy,
 * cannot-open, schema-mismatch) for the all and cursor filters, and the full diagnostic for the cursor filter.
 */
async function cursorDiagnosticsFor(provider: string) {
  if (provider !== 'cursor' && provider !== 'all') return undefined
  if (isCursorLoading()) return { reason: 'loading' as const, message: 'Cursor data is still loading in the background; this page updates when it is ready.' }
  return provider === 'cursor' ? await getCursorDiagnostics() : getCursorParseFailure()
}

export async function loadTracker(period: Period, provider: string) {
  await loadPricing()
  const { range, label } = getDateRange(period)
  const projects = filterProjectsByName(await parseAllSessions(range, provider, { nonBlockingCursor: true }), [], [])
  const report = buildJsonReport(projects, label, period)
  const providerDiagnostics = await cursorDiagnosticsFor(provider)
  return { ...report, provider, ...(providerDiagnostics ? { providerDiagnostics } : {}) }
}

export async function loadTrackerProjects(period: Period, provider: string) {
  await loadPricing()
  const { range } = getDateRange(period)
  return filterProjectsByName(await parseAllSessions(range, provider, { nonBlockingCursor: true }), [], [])
}

export function dominantModel(modelBreakdown: Record<string, { calls: number; costUSD: number }>): string {
  let best: { name: string; cost: number } | null = null
  for (const [name, d] of Object.entries(modelBreakdown)) {
    if (!best || d.costUSD > best.cost) best = { name, cost: d.costUSD }
  }
  return best ? best.name : ''
}

export function buildSessionsIndex(projects: Awaited<ReturnType<typeof loadTrackerProjects>>) {
  const out: Array<{
    sessionId: string
    project: string
    projectPath: string
    firstTs: string
    lastTs: string
    apiCalls: number
    cost: number
    estimatedCost: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    dominantModel: string
    toolCount: number
    mcpCount: number
  }> = []
  for (const p of projects) {
    for (const s of p.sessions) {
      out.push({
        sessionId: s.sessionId,
        project: p.project,
        projectPath: p.projectPath,
        firstTs: s.firstTimestamp,
        lastTs: s.lastTimestamp,
        apiCalls: s.apiCalls,
        cost: s.totalCostUSD,
        estimatedCost: s.estimatedCostUSD ?? 0,
        inputTokens: s.totalInputTokens,
        outputTokens: s.totalOutputTokens,
        cacheReadTokens: s.totalCacheReadTokens,
        cacheWriteTokens: s.totalCacheWriteTokens,
        dominantModel: dominantModel(s.modelBreakdown),
        toolCount: Object.keys(s.toolBreakdown).length,
        mcpCount: Object.keys(s.mcpBreakdown).length,
      })
    }
  }
  out.sort((a, b) => b.cost - a.cost)
  return out
}

export function buildSessionDetail(projects: Awaited<ReturnType<typeof loadTrackerProjects>>, sessionId: string) {
  for (const p of projects) {
    const s = p.sessions.find((x) => x.sessionId === sessionId)
    if (!s) continue
    const models = Object.entries(s.modelBreakdown)
      .sort(([, a], [, b]) => b.costUSD - a.costUSD)
      .map(([name, d]) => ({
        name, calls: d.calls, cost: d.costUSD, estimatedCost: d.estimatedCostUSD ?? 0,
        inputTokens: d.tokens.inputTokens,
        outputTokens: d.tokens.outputTokens,
        cacheReadTokens: d.tokens.cacheReadInputTokens,
        cacheWriteTokens: d.tokens.cacheCreationInputTokens,
      }))
    const tools = Object.entries(s.toolBreakdown)
      .map(([name, d]) => ({ name, calls: d.calls }))
      .sort((a, b) => b.calls - a.calls)
    const mcp = Object.entries(s.mcpBreakdown)
      .map(([name, d]) => ({ name, calls: d.calls }))
      .sort((a, b) => b.calls - a.calls)
    const bash = Object.entries(s.bashBreakdown)
      .map(([name, d]) => ({ name, calls: d.calls }))
      .sort((a, b) => b.calls - a.calls)
    const categories = Object.entries(s.categoryBreakdown)
      .map(([name, d]) => ({ name, turns: d.turns, cost: d.costUSD, editTurns: d.editTurns, oneShotTurns: d.oneShotTurns, retries: d.retries }))
      .filter((c) => c.turns > 0)
      .sort((a, b) => b.cost - a.cost)
    // Daily breakdown across the session (most sessions are 1 day,
    // but long-running ones may span multiple).
    const dailyMap = new Map<string, { calls: number; cost: number; estimatedCost: number }>()
    for (const turn of s.turns) {
      for (const call of turn.assistantCalls) {
        const day = call.timestamp.slice(0, 10)
        const cur = dailyMap.get(day) ?? { calls: 0, cost: 0, estimatedCost: 0 }
        cur.calls += 1
        cur.cost += call.costUSD
        if (call.costIsEstimated) cur.estimatedCost += call.costUSD
        dailyMap.set(day, cur)
      }
    }
    const daily = [...dailyMap.entries()].sort().map(([date, d]) => ({ date, calls: d.calls, cost: d.cost, estimatedCost: d.estimatedCost }))
    return {
      sessionId: s.sessionId,
      project: p.project,
      projectPath: p.projectPath,
      firstTs: s.firstTimestamp,
      lastTs: s.lastTimestamp,
      apiCalls: s.apiCalls,
      turnCount: s.turns.length,
      cost: s.totalCostUSD,
      estimatedCost: s.estimatedCostUSD ?? 0,
      inputTokens: s.totalInputTokens,
      outputTokens: s.totalOutputTokens,
      cacheReadTokens: s.totalCacheReadTokens,
      cacheWriteTokens: s.totalCacheWriteTokens,
      models, tools, mcp, bash, categories, daily,
    }
  }
  return null
}
