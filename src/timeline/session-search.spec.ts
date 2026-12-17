import { describe, it, expect } from 'vitest'
import { matchEvent, normalizeQuery, providerOf, searchSessions, SearchQueryError, type SessionSearchDeps } from './session-search.js'
import type { SessionSummary } from './session-scan.js'
import type { TimelineEvent } from './types.js'
import { parseSearchParams } from './server-search.js'
import { formatSearch } from '../commands/search.js'
import { encodeProjectDir } from '../mcp/view.js'

const SECRET = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T10:00:00.000Z`

function sum(id: string, cwd: string, n: number): SessionSummary {
  return { sessionId: id, projectId: encodeProjectDir(cwd), cwd, firstTs: day(n), lastTs: day(n), eventCount: 3, lastHookType: 'Stop', hasStop: true, isLive: false, hasLiveCapture: false }
}
function ev(sessionId: string, o: Partial<TimelineEvent>): TimelineEvent {
  return { ts: day(10), sessionId, projectId: '', cwd: '/p', hookType: 'PostToolUse', ...o }
}

const SUMMARIES = [sum('a', '/code/app', 10), sum('cursor-b', '/code/app', 12), sum('c', '/code/other', 11)]
const EVENTS: Record<string, TimelineEvent[]> = {
  a: [ev('a', { hookType: 'UserPromptSubmit', prompt: 'please fix the flaky migration test' }), ev('a', { toolName: 'Bash', toolInput: '{"command":"pnpm test migration"}', toolOutput: 'ok' })],
  'cursor-b': [ev('cursor-b', { ts: day(12), toolName: 'Read', toolInput: '{"file":"migration.sql"}', toolOutput: `boom ${SECRET}`, isError: true })],
  c: [ev('c', { toolName: 'Read', toolInput: 'nothing here' })],
}
function deps(over: Partial<SessionSearchDeps> = {}): SessionSearchDeps {
  return { summaries: async () => SUMMARIES, sessionEvents: async (id) => EVENTS[id] ?? [], ...over }
}

describe('searchSessions', () => {
  it('lists matching sessions newest first with counts and kinds', async () => {
    const r = await searchSessions(deps(), { query: 'Migration' })
    expect(r.sessions.map((s) => s.sessionId)).toEqual(['cursor-b', 'a'])
    expect(r.sessions[1]).toMatchObject({ provider: 'claude', matches: 2 })
    expect(r.sessions[1]!.hits.map((h) => h.kind)).toEqual(['prompt', 'input'])
    expect(r.sessions[0]!.provider).toBe('cursor')
    expect(r).toMatchObject({ candidates: 3, scanned: 3, truncated: false })
  })

  it('filters by provider, project, tool, errors and date', async () => {
    expect((await searchSessions(deps(), { query: 'migration', provider: 'cursor' })).sessions.map((s) => s.sessionId)).toEqual(['cursor-b'])
    expect((await searchSessions(deps(), { query: 'migration', scope: { kind: 'path', path: '/code/other' } })).sessions).toEqual([])
    expect((await searchSessions(deps(), { query: 'migration', tools: ['Bash'] })).sessions.map((s) => s.sessionId)).toEqual(['a'])
    expect((await searchSessions(deps(), { query: 'migration', errorsOnly: true })).sessions.map((s) => s.sessionId)).toEqual(['cursor-b'])
    expect((await searchSessions(deps(), { query: 'migration', since: day(11) })).sessions.map((s) => s.sessionId)).toEqual(['cursor-b'])
  })

  it('scrubs before matching: a secret is neither found nor shown', async () => {
    expect((await searchSessions(deps(), { query: SECRET.slice(0, 24) })).sessions).toEqual([])
    const r = await searchSessions(deps(), { query: 'boom' })
    expect(JSON.stringify(r)).not.toContain(SECRET)
  })

  it('stops at the session cap, the result cap and the time budget, and says so', async () => {
    expect(await searchSessions(deps(), { query: 'migration', maxSessions: 1 })).toMatchObject({ scanned: 1, truncated: true })
    expect(await searchSessions(deps(), { query: 'migration', maxResults: 1 })).toMatchObject({ truncated: true })
    let t = 0
    const slow = deps({ now: () => (t += 5000) })
    expect((await searchSessions(slow, { query: 'migration', timeBudgetMs: 8000 })).truncated).toBe(true)
  })

  it('skips an unreadable session and honours abort', async () => {
    const flaky = deps({ sessionEvents: async (id) => { if (id === 'a') throw new Error('gone'); return EVENTS[id] ?? [] } })
    expect((await searchSessions(flaky, { query: 'migration' })).sessions.map((s) => s.sessionId)).toEqual(['cursor-b'])
    const ac = new AbortController(); ac.abort()
    await expect(searchSessions(deps(), { query: 'migration', signal: ac.signal })).rejects.toThrow(/abort/)
  })

  it('validates the query', () => {
    expect(() => normalizeQuery('x')).toThrow(SearchQueryError)
    expect(() => normalizeQuery('x'.repeat(201))).toThrow(SearchQueryError)
    expect(normalizeQuery('  ok  ')).toBe('ok')
    expect(providerOf('cursor-1')).toBe('cursor')
    expect(matchEvent(ev('a', { toolName: 'Bash' }), 'bash', {})?.kind).toBe('tool')
  })
})

describe('search params and CLI output', () => {
  it('parses the route parameters and rejects bad ones', () => {
    expect(parseSearchParams(new URL('http://x/api/session-search.json?q=foo&period=today&provider=cursor&tools=Bash,Read&err=1&limit=5000')))
      .toMatchObject({ query: 'foo', period: 'today', provider: 'cursor', tools: ['Bash', 'Read'], errorsOnly: true, limit: 300 })
    expect(parseSearchParams(new URL('http://x/?q=foo&period=decade'))).toHaveProperty('error')
    expect(parseSearchParams(new URL('http://x/?q=foo&provider=vim'))).toHaveProperty('error')
  })

  it('prints sessions, hits and a stopped-early note', async () => {
    const out = formatSearch(await searchSessions(deps(), { query: 'migration', maxSessions: 2 }))
    expect(out).toContain('cursor-b')
    expect(out).toContain('stopped early')
    expect(formatSearch({ query: 'zz', sessions: [], candidates: 3, scanned: 3, truncated: false })).toContain('No matches')
  })
})
