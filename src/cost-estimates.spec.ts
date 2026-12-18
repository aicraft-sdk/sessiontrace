import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportCsv, exportJson } from './export.js'
import { providerCallToTurn } from './parser/providers.js'
import { buildSessionSummary } from './parser/claude.js'
import { estimatedOf } from './parser/estimates.js'
import { classifyTurn } from './classifier.js'
import { buildJsonReport, buildPeriodData } from './commands/_shared.js'
import { aggregateProjectsIntoDays, buildPeriodDataFromDays } from './day-aggregator.js'
import { estimateMark, estimateNote, renderStatusBar, stripAnsi } from './format.js'
import { markCursorEstimate, priceCursorCall } from './providers/cursor.js'
import { buildSessionDetail, buildSessionsIndex } from './timeline/server-tracker.js'
import { buildAppSummary } from './timeline/server-app.js'
import { JS } from './timeline/web-js.js'
import { TRACKER_JS } from './timeline/web-js-tracker.js'
import { TRACKER_CHART_JS } from './timeline/web-js-tracker-chart.js'
import { UI_JS } from './timeline/web-js-ui.js'
import { escapeHtml } from './__fixtures__/craftflow-web/render-kit.js'
import type { ParsedProviderCall } from './providers/types.js'
import type { ProjectSummary } from './types.js'

// Estimated costs (Cursor without exact token counts or in Auto mode, cursor-agent): the flag a provider sets on a call
// must reach every total, and every place a total is shown must say how much of it is estimated.

const today = new Date()
const ts = (h: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), h).toISOString()

function providerCall(o: Partial<ParsedProviderCall>): ParsedProviderCall {
  return {
    provider: 'cursor', model: 'default', inputTokens: 100, outputTokens: 50, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
    cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 1, tools: [], bashCommands: [], timestamp: ts(9),
    speed: 'standard', deduplicationKey: `k${Math.random()}`, userMessage: 'hi', sessionId: 's1', ...o,
  }
}

function session(id: string, calls: ParsedProviderCall[]) {
  return buildSessionSummary(id, 'proj', calls.map((c) => classifyTurn(providerCallToTurn({ ...c, sessionId: id }))))
}

function project(name: string, sessions: ReturnType<typeof session>[]): ProjectSummary {
  return { project: name, projectPath: `/code/${name}`, sessions, totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0), ...estimatedOf(sessions), totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0) }
}

// One project mixing an exact Claude call ($2), an Auto-mode Cursor call ($1, estimated) and a Cursor call with a
// named model but estimated tokens ($0.5, estimated).
const mixed = () => project('web', [
  session('claude-1', [providerCall({ provider: 'claude', model: 'claude-sonnet-4-5', costUSD: 2, timestamp: ts(8) })]),
  session('cursor-1', [
    providerCall({ costUSD: 1, costIsEstimated: true, timestamp: ts(9) }),
    providerCall({ model: 'gpt-5', costUSD: 0.5, costIsEstimated: true, timestamp: ts(10) }),
  ]),
])

describe('pricing marks Cursor calls', () => {
  it('Auto mode (no model, or "default") is an estimate even with exact counts; a named model with exact counts is not', () => {
    expect(priceCursorCall(providerCall({ model: 'default', costUSD: 0 })).costIsEstimated).toBe(true)
    expect(priceCursorCall(providerCall({ model: '', costUSD: 0 })).costIsEstimated).toBe(true)
    expect(priceCursorCall(providerCall({ model: 'gpt-5', costUSD: 0 })).costIsEstimated).toBeUndefined()
    expect(priceCursorCall(providerCall({ model: 'gpt-5', costUSD: 0, costIsEstimated: true })).costIsEstimated).toBe(true)
  })

  it('a call from a results cache written before the mark existed is marked when handed out', () => {
    const cached = providerCall({ model: 'default', costUSD: 0.7 })
    expect(cached.costIsEstimated).toBeUndefined()
    expect(markCursorEstimate(cached)).toMatchObject({ costIsEstimated: true, costUSD: 0.7 })
    const named = providerCall({ model: 'gpt-5' })
    expect(markCursorEstimate(named)).toBe(named)
  })
})

describe('the flag reaches every total', () => {
  it('parsed calls, sessions, models and projects', () => {
    const p = mixed()
    const cursor = p.sessions.find((s) => s.sessionId === 'cursor-1')!
    expect(cursor.turns.flatMap((t) => t.assistantCalls).every((c) => c.costIsEstimated)).toBe(true)
    expect(cursor.estimatedCostUSD).toBe(1.5)
    expect(p.sessions.find((s) => s.sessionId === 'claude-1')!.estimatedCostUSD).toBeUndefined()
    expect(p.estimatedCostUSD).toBe(1.5)
    expect(p.totalCostUSD).toBe(3.5)
  })

  it('the JSON report: overview, daily, projects, models and top sessions', () => {
    const r = buildJsonReport([mixed()], 'Today', 'today')
    expect(r.overview).toMatchObject({ cost: 3.5, estimatedCost: 1.5 })
    expect(r.daily.reduce((s, d) => s + d.estimatedCost, 0)).toBe(1.5)
    expect(r.projects[0]).toMatchObject({ cost: 3.5, estimatedCost: 1.5 })
    // The cost chart's splits add up to each day's cost, by model, project and provider.
    for (const d of r.daily) {
      for (const split of [d.byModel, d.byProject, d.byProvider]) {
        expect(Object.values(split).reduce((s, v) => s + v, 0)).toBeCloseTo(d.cost)
      }
    }
    const byModel = Object.fromEntries(r.models.map((m) => [m.name, m.estimatedCost]))
    expect(Object.values(byModel).sort()).toEqual([0, 0.5, 1])
    expect(r.topSessions.find((s) => s.sessionId === 'cursor-1')!.estimatedCost).toBe(1.5)
    expect(r.topSessions.find((s) => s.sessionId === 'claude-1')!.estimatedCost).toBe(0)
  })

  it('period data, from sessions and from the daily cache, agree', () => {
    const p = mixed()
    expect(buildPeriodData('Today', [p]).estimatedCost).toBe(1.5)
    const days = aggregateProjectsIntoDays([p])
    expect(days.reduce((s, d) => s + d.estimatedCost, 0)).toBe(1.5)
    expect(buildPeriodDataFromDays(days, 'Today').estimatedCost).toBe(1.5)
    // A cache entry written before version 6 has no estimatedCost: it counts as 0, never NaN.
    const old = days.map(({ estimatedCost: _e, ...rest }) => rest) as unknown as typeof days
    expect(buildPeriodDataFromDays(old, 'Today').estimatedCost).toBe(0)
  })

  it('the serve session list and session detail', () => {
    const idx = buildSessionsIndex([mixed()])
    expect(idx.find((s) => s.sessionId === 'cursor-1')!.estimatedCost).toBe(1.5)
    const d = buildSessionDetail([mixed()], 'cursor-1')!
    expect(d.estimatedCost).toBe(1.5)
    expect(d.daily.reduce((s, x) => s + x.estimatedCost, 0)).toBe(1.5)
    expect(d.models.map((m) => m.estimatedCost).sort()).toEqual([0.5, 1])
  })

  it('the menu bar summary: today and each live session', async () => {
    const s = await buildAppSummary({
      today: async () => ({ currency: 'USD', overview: { cost: 3.5, estimatedCost: 1.5, calls: 3, sessions: 2 } }),
      live: async () => [
        { sessionId: 'x', cwd: '/a/web', modelName: 'Auto (est.)', inputTokens: 0, outputTokens: 0, totalCostUsd: 1.5, estimatedCostUsd: 1.5, burnRateUsdPerHour: 0, contextPct: null, status: 'live', lastTs: ts(10) },
        { sessionId: 'y', cwd: '/a/api', modelName: 'Sonnet 4.5', inputTokens: 0, outputTokens: 0, totalCostUsd: 2, burnRateUsdPerHour: 0, contextPct: null, status: 'live', lastTs: ts(10) },
      ],
    })
    expect(s.today.estimatedCost).toBe(1.5)
    expect(s.live.sessions.map((x) => x.estimatedCostUsd)).toEqual([1.5, 0])
  })
})

describe('terminal output', () => {
  it('estimateMark and estimateNote are empty for exact costs', () => {
    expect(estimateMark(0)).toBe('')
    expect(estimateMark(undefined)).toBe('')
    expect(estimateMark(0.01)).toBe('≈')
    expect(estimateNote(0)).toBe('')
    expect(estimateNote(1.5)).toMatch(/^ \(≈.*1\.50 estimated\)$/)
  })

  it('status marks today and the month and explains the mark', () => {
    const out = stripAnsi(renderStatusBar([mixed()]))
    expect(out).toMatch(/Today\s+≈\S*3\.50/)
    expect(out).toMatch(/Month\s+≈\S*3\.50/)
    expect(out).toContain('≈ includes estimates')
    const exact = stripAnsi(renderStatusBar([project('api', [session('c', [providerCall({ provider: 'claude', model: 'claude-sonnet-4-5', costUSD: 2 })])])]))
    expect(exact).not.toContain('≈')
  })
})

describe('Token Tracker page', () => {
  // The helpers from the page's shared bundle, executed in a vm with the tracker renderer (not string-matched).
  function page(data: unknown): string {
    const helpers = JS.slice(JS.indexOf('function fmtCost(n)'), JS.indexOf('function fmtTokens(n)'))
    expect(helpers).toContain('function fmtCost(n)')
    const ctx = vm.createContext({
      escapeHtml, STATE: { provider: 'all', period: 'today' }, TRACKER_DATA: data, trackerQuery: () => '', render: () => {}, gotoTrackerSessions: () => {},
      fmtTokens: (n: number) => String(n ?? 0), bar: () => '', shortProject: (s: string) => s,
    })
    vm.runInContext(helpers + UI_JS + TRACKER_JS + TRACKER_CHART_JS, ctx)
    return vm.runInContext('renderTracker()', ctx) as string
  }

  it('marks the total, the project, the model and the top session, with how much is estimated', () => {
    const r = buildJsonReport([mixed()], 'Today', 'today')
    const html = page(r)
    expect(html).toContain('≈$3.50')
    expect(html).toContain('≈$1.50 estimated')
    expect(html).toContain('$1.50 of this is estimated: Cursor usage without exact token counts')
    // The exact Claude session is shown without a mark.
    expect(html).toMatch(/claude-1[\s\S]*?class="right gold">\$2\.00</)
  })

  it('shows no mark when nothing is estimated', () => {
    const r = buildJsonReport([project('api', [session('c', [providerCall({ provider: 'claude', model: 'claude-sonnet-4-5', costUSD: 2 })])])], 'Today', 'today')
    expect(page(r)).not.toContain('≈')
  })
})

describe('exports', () => {
  it('CSV has an Estimated column next to Cost; JSON sessions carry estimatedCost', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-est-'))
    try {
      const folder = await exportCsv([{ label: '30 Days', projects: [mixed()] }], join(dir, 'csv'))
      const projects = readFileSync(join(folder, 'projects.csv'), 'utf8').split('\n')
      expect(projects[0]).toMatch(/Cost \(USD\),Estimated \(USD\)/)
      expect(projects[1]).toContain('3.5,1.5')
      const sessions = readFileSync(join(folder, 'sessions.csv'), 'utf8')
      expect(sessions).toContain('Estimated (USD)')
      expect(readFileSync(join(folder, 'README.txt'), 'utf8')).toContain('Estimated is the part of Cost')
      const file = await exportJson([{ label: '30 Days', projects: [mixed()] }], join(dir, 'out.json'))
      expect(readFileSync(file, 'utf8')).toContain('"estimatedCost": 1.5')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
