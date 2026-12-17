import { describe, it, expect, vi } from 'vitest'
import { buildTools, periodFor, type ToolDeps } from './tools.js'
import { resolveScope, inScope, parseWhen, compactEvent, encodeProjectDir } from './view.js'
import type { SessionSummary as ScanSummary } from '../timeline/session-scan.js'
import type { TimelineEvent } from '../timeline/types.js'
import type { ProjectSummary, SessionSummary as CostSession, ParsedApiCall } from '../types.js'

const NOW = Date.parse('2026-12-15T12:00:00Z')
const PROJ = '/Users/dev/code/my-app'
const OTHER = '/Users/dev/code/other'
const SECRET = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()

function scan(id: string, cwd: string, o: Partial<ScanSummary> = {}): ScanSummary {
  return { sessionId: id, projectId: encodeProjectDir(cwd), cwd, firstTs: ago(60), lastTs: ago(30), eventCount: 10, lastHookType: 'Stop', hasStop: true, isLive: false, hasLiveCapture: true, ...o }
}

function call(provider: string, model: string, costUSD: number, ts = ago(40), costIsEstimated = provider === 'cursor'): ParsedApiCall {
  return { provider, model, costUSD, timestamp: ts, ...(costIsEstimated ? { costIsEstimated } : {}), usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }, tools: [], mcpTools: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard', bashCommands: [], deduplicationKey: `${provider}${ts}${Math.random()}` } as ParsedApiCall
}

function costSession(id: string, calls: ParsedApiCall[]): CostSession {
  const total = calls.reduce((s, c) => s + c.costUSD, 0)
  const estimated = calls.reduce((s, c) => s + (c.costIsEstimated ? c.costUSD : 0), 0)
  const modelBreakdown: CostSession['modelBreakdown'] = {}
  for (const c of calls) {
    const m = modelBreakdown[c.model] ?? { calls: 0, costUSD: 0, tokens: c.usage }
    m.calls++; m.costUSD += c.costUSD
    modelBreakdown[c.model] = m
  }
  return {
    sessionId: id, project: 'p', firstTimestamp: calls[0]?.timestamp ?? ago(60), lastTimestamp: calls.at(-1)?.timestamp ?? ago(30),
    totalCostUSD: total, ...(estimated ? { estimatedCostUSD: estimated } : {}), totalInputTokens: 10, totalOutputTokens: 5, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: calls.length,
    turns: [{ userMessage: 'x', assistantCalls: calls, timestamp: calls[0]?.timestamp ?? ago(60), sessionId: id, category: 'coding', retries: 0, hasEdits: true }],
    modelBreakdown, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {},
    categoryBreakdown: { coding: { turns: 1, costUSD: total, retries: 0, editTurns: 2, oneShotTurns: 1 } } as CostSession['categoryBreakdown'],
  }
}

function project(path: string, sessions: CostSession[], name = encodeProjectDir(path)): ProjectSummary {
  return { project: name, projectPath: path.replace(/-/g, '/'), sessions, totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0), totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0) }
}

function ev(o: Partial<TimelineEvent> & { hookType: TimelineEvent['hookType'] }): TimelineEvent {
  return { ts: ago(50), sessionId: 's-live', projectId: '', cwd: PROJ, ...o }
}

const LIVE_EVENTS: TimelineEvent[] = [
  ev({ hookType: 'UserPromptSubmit', ts: ago(50), prompt: `deploy it, token ${SECRET}` }),
  ev({ hookType: 'PreToolUse', ts: ago(49), toolName: 'Bash', toolInput: '{"command":"pnpm test"}' }),
  ev({ hookType: 'PostToolUse', ts: ago(48), toolName: 'Bash', toolInput: '{"command":"pnpm test"}', toolOutput: `Error: 3 failed, env ${SECRET}`, isError: true }),
  ev({ hookType: 'PostToolUse', ts: ago(47), toolName: 'Read', toolInput: '{"file_path":"a.ts"}', toolOutput: 'file body' }),
  ev({ hookType: 'PreCompact', ts: ago(46), reason: 'auto' }),
  ev({ hookType: 'SubagentStart', ts: ago(45), agentType: 'Explore' }),
  ev({ hookType: 'Notification', ts: ago(44), reason: 'permission_prompt', detail: 'Claude needs your permission' }),
  ev({ hookType: 'StopFailure', ts: ago(43), reason: 'rate_limit', detail: 'Rate limited; retry later' }),
]

function deps(o: Partial<ToolDeps> = {}): ToolDeps {
  return {
    summaries: async () => [
      scan('s-live', PROJ, { isLive: true, hasStop: false, lastHookType: 'PostToolUse', lastTs: ago(1) }),
      scan('s-old', PROJ, { lastTs: ago(300) }),
      scan('s-failed', `${PROJ}/packages/api`, { lastHookType: 'StopFailure', lastTs: ago(20) }),
      scan('s-other', OTHER, { lastTs: ago(10) }),
      scan('s-ancient', PROJ, { lastTs: new Date(NOW - 30 * 86_400_000).toISOString() }),
    ],
    sessionEvents: async (id) => (id === 's-live' ? LIVE_EVENTS : []),
    costProjects: async () => [
      project(PROJ, [costSession('s-live', [call('claude', 'Opus 4.6', 1.25), call('claude', 'Sonnet 4.5', 0.25)]), costSession('cur-1', [call('cursor', 'Auto (est.)', 0.5)])]),
      project(OTHER, [costSession('s-other', [call('codex', 'GPT-5', 2)])]),
    ],
    searchIndex: () => [],
    anomalies: (events) => (events.length ? [{ type: 'error_tool', nodeId: 'n', severity: 'error', message: 'Tool call returned is_error=true', hint: 'fix it' }] : []),
    cursorStatus: () => undefined,
    defaultProject: PROJ,
    now: () => NOW,
    ...o,
  }
}

async function run(name: string, args: Record<string, unknown> = {}, d: ToolDeps = deps()): Promise<Record<string, unknown>> {
  const tool = buildTools(d).find((t) => t.name === name)!
  return (await tool.handler(args, { signal: new AbortController().signal })) as Record<string, unknown>
}

describe('list_sessions', () => {
  it('defaults to the agent project (and its subfolders) and the last 7 days, newest first, with cost joined', async () => {
    const r = await run('list_sessions')
    const rows = r['sessions'] as Array<Record<string, unknown>>
    expect(rows.map((x) => x['sessionId'])).toEqual(['s-live', 's-failed', 'cur-1', 's-old'])
    expect(rows[0]).toMatchObject({ status: 'live', costUSD: 1.5, providers: ['claude'], model: 'Opus 4.6', apiCalls: 2 })
    expect(rows[1]).toMatchObject({ status: 'failed', lastEvent: 'StopFailure' })
    expect(r['scope']).toBe(PROJ)
  })

  it('adds cost-only sessions with status unknown and marks Cursor costs as estimates', async () => {
    const rows = (await run('list_sessions'))['sessions'] as Array<Record<string, unknown>>
    const cur = rows.find((x) => x['sessionId'] === 'cur-1')!
    expect(cur['status']).toBe('unknown')
    expect(cur['costNote']).toMatch(/^includes \$0\.5 estimated/)
    expect(cur['estimatedUSD']).toBe(0.5)
    expect(rows.find((x) => x['sessionId'] === 's-live')!['costNote']).toBeUndefined()
  })

  it('project "*" covers everything; a name fragment matches; status and limit filter', async () => {
    const all = (await run('list_sessions', { project: '*' }))['sessions'] as Array<Record<string, unknown>>
    expect(all.map((x) => x['sessionId'])).toContain('s-other')
    const other = (await run('list_sessions', { project: 'OTHER' }))['sessions'] as Array<Record<string, unknown>>
    expect(other.map((x) => x['sessionId'])).toEqual(['s-other'])
    const failed = (await run('list_sessions', { status: 'failed' }))['sessions'] as unknown[]
    expect(failed).toHaveLength(1)
    const limited = await run('list_sessions', { limit: 1 })
    expect(limited['sessions']).toHaveLength(1)
    expect(limited['more']).toMatch(/^3 more/)
  })

  it('without a default project it covers all projects', async () => {
    const r = await run('list_sessions', {}, deps({ defaultProject: null }))
    expect(r['scope']).toBe('all projects')
  })

  it('reports Cursor still loading, and rejects a malformed since', async () => {
    const r = await run('list_sessions', {}, deps({ cursorStatus: () => 'Cursor data is still loading' }))
    expect(r['cursor']).toBe('Cursor data is still loading')
    await expect(run('list_sessions', { since: 'yesterday' })).rejects.toThrow(/ISO 8601/)
  })
})

describe('get_session', () => {
  it('without session_id explains the live session in the project: errors, API errors, compactions, cost', async () => {
    const r = await run('get_session')
    expect(r['sessionId']).toBe('s-live')
    expect(r['status']).toBe('live')
    expect(r['counts']).toEqual({ events: 8, prompts: 1, toolCalls: 2, toolErrors: 1, apiErrors: 1, compactions: 1, subagents: 1 })
    expect(r['lastTurnEnd']).toMatchObject({ event: 'StopFailure', reason: 'rate_limit' })
    expect(r['tools']).toEqual([{ name: 'Bash', calls: 1, errors: 1 }, { name: 'Read', calls: 1, errors: 0 }])
    expect((r['anomalies'] as { counts: unknown }).counts).toEqual({ error_tool: 1 })
    expect(r['cost']).toMatchObject({ totalUSD: 1.5, providers: ['claude'], models: [{ name: 'Opus 4.6' }, { name: 'Sonnet 4.5' }] })
    expect((r['cost'] as { activities: unknown[] }).activities[0]).toMatchObject({ category: 'coding', oneShotRate: 0.5 })
  })

  it('never returns a secret from tool output, and returns no prompt text', async () => {
    const text = JSON.stringify(await run('get_session'))
    expect(text).not.toContain(SECRET)
    expect(text).toContain('[redacted]')
    expect(text).not.toContain('deploy it')
  })

  it('falls back to the newest session when none is live; a missing id is a readable error', async () => {
    const d = deps({ summaries: async () => [scan('a', PROJ, { lastTs: ago(90) }), scan('b', PROJ, { lastTs: ago(5) })] })
    expect((await run('get_session', {}, d))['sessionId']).toBe('b')
    await expect(run('get_session', { session_id: 'nope' })).rejects.toThrow(/not found/)
    await expect(run('get_session', { project: '/elsewhere' })).rejects.toThrow(/No sessions found for \/elsewhere/)
  })

  it('a session with cost data but no events says how to capture events', async () => {
    const r = await run('get_session', { session_id: 'cur-1' })
    expect(r['eventsMissing']).toMatch(/init-hooks/)
    expect((r['cost'] as { note: string }).note).toMatch(/^includes \$0\.5 estimated/)
  })
})

describe('session_timeline', () => {
  it('pages newest first, with input snippets but no output or prompt text by default', async () => {
    const r = await run('session_timeline', { limit: 3 })
    const events = r['events'] as Array<Record<string, unknown>>
    expect(events.map((e) => e['event'])).toEqual(['StopFailure', 'Notification', 'SubagentStart'])
    expect(r['next']).toEqual({ offset: 3 })
    expect(r['total']).toBe(8)
    const all = JSON.stringify(await run('session_timeline', { limit: 200 }))
    expect(all).not.toContain('file body')
    expect(all).not.toContain('deploy it')
  })

  it('include_text adds scrubbed output and prompt snippets; filters by tool and errors', async () => {
    const r = await run('session_timeline', { include_text: true, order: 'oldest' })
    const events = r['events'] as Array<Record<string, unknown>>
    expect(events[0]!['prompt']).toBe('deploy it, token [redacted]')
    expect(JSON.stringify(r)).not.toContain(SECRET)
    const errs = (await run('session_timeline', { errors_only: true }))['events'] as Array<Record<string, unknown>>
    expect(errs.map((e) => e['event'])).toEqual(['StopFailure', 'PostToolUse'])
    const reads = (await run('session_timeline', { tools: ['Read'] }))['events'] as unknown[]
    expect(reads).toHaveLength(1)
  })
})

describe('search_events', () => {
  it('asks the index newest first, over-fetches for a project scope, then filters by project', async () => {
    const searchIndex = vi.fn(() => [
      ev({ hookType: 'PostToolUse', sessionId: 'x', cwd: OTHER, toolName: 'Bash', toolInput: 'pnpm build' }),
      ev({ hookType: 'PostToolUse', sessionId: 'y', cwd: PROJ, toolName: 'Bash', toolInput: 'pnpm build' }),
    ])
    const r = await run('search_events', { query: 'pnpm', tools: ['Bash'], errors_only: true, since: '2h', limit: 5 }, deps({ searchIndex }))
    expect(searchIndex).toHaveBeenCalledWith({ order: 'desc', limit: 50, search: 'pnpm', tools: ['Bash'], errorsOnly: true, since: ago(120) })
    expect((r['events'] as Array<Record<string, unknown>>).map((e) => e['sessionId'])).toEqual(['y'])
  })

  it('an empty result explains where search data comes from; an index failure suggests reindex', async () => {
    expect((await run('search_events', { query: 'x' }))['note']).toMatch(/reindex/)
    const broken = deps({ searchIndex: () => { throw new Error('SQLITE_CORRUPT') } })
    await expect(run('search_events', {}, broken)).rejects.toThrow(/reindex/)
  })
})

describe('cost_summary', () => {
  it('sums the project by provider, model and day, marking Cursor as an estimate', async () => {
    const r = await run('cost_summary', { period: 'week' })
    expect(r).toMatchObject({ period: 'week', totalUSD: 2, estimatedUSD: 0.5, sessions: 2, apiCalls: 3 })
    expect(r['note']).toMatch(/^includes \$0\.5 estimated/)
    expect(r['byProvider']).toEqual([{ name: 'claude', costUSD: 1.5, calls: 2 }, { name: 'cursor', costUSD: 0.5, calls: 1, estimatedUSD: 0.5 }])
    expect((r['byModel'] as Array<{ name: string }>)[0]!.name).toBe('Opus 4.6')
    expect(r['byDay']).toEqual([{ date: ago(40).slice(0, 10), costUSD: 2 }])
  })

  it('matches a project whose folder name has dashes through the encoded name', async () => {
    const dashed = '/Users/dev/my-dashed-app'
    const d = deps({ defaultProject: dashed, costProjects: async () => [project(dashed, [costSession('z', [call('claude', 'Opus 4.6', 3)])])] })
    expect((await run('cost_summary', {}, d))['totalUSD']).toBe(3)
  })
})

describe('helpers', () => {
  it('periodFor picks the narrowest period that covers since', () => {
    const now = new Date(2026, 11, 15, 12).getTime()
    expect(periodFor(new Date(2026, 11, 15, 1).toISOString(), now)).toBe('today')
    expect(periodFor(new Date(2026, 11, 10).toISOString(), now)).toBe('week')
    expect(periodFor(new Date(2026, 11, 1).toISOString(), now)).toBe('30days')
    expect(periodFor(new Date(2026, 9, 1).toISOString(), now)).toBe('all')
    expect(periodFor(undefined, now)).toBe('all')
  })

  it('scopes: path prefix only at a separator, all, fragments', () => {
    const s = resolveScope(undefined, '/a/b/')
    expect(inScope(s, '/a/b')).toBe(true)
    expect(inScope(s, '/a/b/c')).toBe(true)
    expect(inScope(s, '/a/bc')).toBe(false)
    expect(inScope(resolveScope('all', '/a'), '/z')).toBe(true)
    expect(inScope(resolveScope('Web', null), '/x/my-web')).toBe(true)
  })

  it('parseWhen accepts windows and ISO dates', () => {
    expect(parseWhen('30m', NOW, 'since')).toBe(ago(30))
    expect(parseWhen('2026-12-01', NOW, 'since')).toBe('2026-12-01T00:00:00.000Z')
    expect(() => parseWhen('soon', NOW, 'since')).toThrow(RangeError)
  })

  it('compactEvent keeps lifecycle detail but drops output unless asked', () => {
    const e = compactEvent(LIVE_EVENTS[2]!)
    expect(e).toMatchObject({ event: 'PostToolUse', tool: 'Bash', error: true })
    expect(e.output).toBeUndefined()
    expect(compactEvent(LIVE_EVENTS[7]!).detail).toBe('Rate limited; retry later')
  })
})

describe('search_sessions', () => {
  it('finds sessions by text in the agent project, with counts and no text by default', async () => {
    const r = await run('search_sessions', { query: 'pnpm test' })
    const sessions = r['sessions'] as Array<Record<string, unknown>>
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ sessionId: 's-live', provider: 'claude', matches: 2 })
    const hits = sessions[0]!['hits'] as Array<Record<string, unknown>>
    expect(hits[0]).toMatchObject({ kind: 'input', tool: 'Bash' })
    expect(hits[0]!['text']).toBeUndefined()
    expect(r['scope']).toBe(PROJ)
  })

  it('adds scrubbed snippets on request, and never matches a secret', async () => {
    const r = await run('search_sessions', { query: 'failed', include_text: true })
    const hit = ((r['sessions'] as Array<Record<string, unknown>>)[0]!['hits'] as Array<Record<string, unknown>>)[0]!
    expect(hit['kind']).toBe('error')
    expect(JSON.stringify(r)).not.toContain(SECRET)
    expect((await run('search_sessions', { query: SECRET.slice(0, 20) }))['sessions']).toEqual([])
  })

  it('rejects a short query and an unknown provider', async () => {
    await expect(run('search_sessions', { query: 'x' })).rejects.toThrow(/at least 2/)
    await expect(run('search_sessions', { query: 'xx', provider: 'vim' })).rejects.toThrow(/provider/)
  })
})

describe('compare_sessions', () => {
  it('needs two ids', async () => {
    await expect(run('compare_sessions', { session_a: 's-live' })).rejects.toThrow(/required/)
  })
  it('compares two sessions and reports an unknown one as an input error', async () => {
    const r = await run('compare_sessions', { session_a: 's-live', session_b: 's-live-2' }, deps({ sessionEvents: async (id) => (id.startsWith('s-live') ? LIVE_EVENTS : []) }))
    expect(r['a']).toMatchObject({ sessionId: 's-live', toolErrors: 1 })
    expect(r['steps']).toBeDefined()
    await expect(run('compare_sessions', { session_a: 's-live', session_b: 'nope' })).rejects.toThrow(/no recorded events/)
  })
})
