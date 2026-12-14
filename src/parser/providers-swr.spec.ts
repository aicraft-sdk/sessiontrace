import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ParsedProviderCall } from '../providers/types.js'

// Stale-while-revalidate and single flight of the Cursor provider inside parseAllSessions (fake clock).
// The 10 s dashboard poll must never start a second multi-minute Cursor parse, and an expired result
// must be served while the refresh runs instead of making the request wait for it.

const h = vi.hoisted(() => ({
  runs: 0,
  active: 0,
  maxActive: 0,
  gates: [] as Array<() => void>,
  mode: 'gated' as 'gated' | 'instant',
  failNext: false,
  version: 0,
  provider: '' as string,
}))

vi.mock('../providers/index.js', () => ({
  discoverAllSessions: vi.fn(async () => [{ path: '/db/state.vscdb', project: 'cursor', provider: h.provider }]),
  getProvider: vi.fn(async () => ({
    name: h.provider,
    createSessionParser: () => ({
      async *parse() {
        h.runs++
        h.active++
        h.maxActive = Math.max(h.maxActive, h.active)
        try {
          if (h.mode === 'gated') await new Promise<void>((r) => { h.gates.push(r) })
          if (h.failNext) { h.failNext = false; throw new Error('worker crashed') }
          const call: ParsedProviderCall = {
            provider: h.provider, model: 'm', inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 1,
            tools: [], bashCommands: [], timestamp: '2026-10-03T10:00:00.000Z', speed: 'standard',
            deduplicationKey: `k-v${h.version}`, userMessage: `v${h.version}`, sessionId: `s-v${h.version}`,
          }
          yield call
        } finally {
          h.active--
        }
      },
    }),
  })),
}))
vi.mock('./claude.js', () => ({
  scanProjectDirs: vi.fn().mockResolvedValue([]),
  buildSessionSummary: vi.fn((id: string, project: string, turns: unknown[]) => ({ sessionId: id, project, apiCalls: turns.length, totalCostUSD: 1, tags: [] })),
  extractMcpTools: vi.fn().mockReturnValue([]),
  unsanitizePath: vi.fn((p: string) => p),
}))
vi.mock('../metadata/store.js', () => ({ readSessions: vi.fn().mockResolvedValue({}) }))

import { clearSessionCache, parseAllSessions, resetCursorStateForTesting, setCursorRefreshTimingForTesting, pendingCursorRefreshes } from './providers.js'
import { reopenCursorParsing, shutdownCursorParsing } from '../providers/cursor-flight.js'

const RANGE_A = { start: new Date(Date.UTC(2026, 9, 3)), end: new Date(Date.UTC(2026, 9, 3, 23, 59, 59, 999)) }
const RANGE_B = { start: new Date(Date.UTC(2026, 8, 26)), end: new Date(Date.UTC(2026, 9, 3, 23, 59, 59, 999)) }
const T0 = Date.UTC(2026, 9, 3, 12, 0, 0)
const sessionIds = (projects: Awaited<ReturnType<typeof parseAllSessions>>) => projects.flatMap((p) => p.sessions.map((s) => s.sessionId))
// Waits for background work, not for a fixed time (the parse does real file I/O, only Date is faked): done when no
// Cursor refresh is pending, or when a parse reached its gate.
const flush = async () => {
  await new Promise<void>((r) => setTimeout(r, 30)) // the call is still discovering sources (real I/O) when it returns
  for (let i = 0; i < 300 && pendingCursorRefreshes() > 0 && h.gates.length === 0; i++) await new Promise<void>((r) => setTimeout(r, 10))
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r))
}
const release = async () => {
  for (let i = 0; i < 10; i++) {
    await flush()
    if (h.gates.length === 0) return
    while (h.gates.length) h.gates.shift()!()
  }
}
// The outer 60 s result cache is keyed by the provider filter; a fresh filter string is an outer miss that
// still reaches the same Cursor source, which is what a poll after the outer cache expired looks like.
let poll = 0
const pollCursor = (range = RANGE_A) => parseAllSessions(range, `cursor#${poll++}`)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  Object.assign(h, { runs: 0, active: 0, maxActive: 0, gates: [], mode: 'gated', failNext: false, version: 0, provider: 'cursor' })
  clearSessionCache()
  resetCursorStateForTesting()
  // This spec is about the stale-while-revalidate and single-flight mechanics: a cold request waits for the
  // parse (long grace) and a failed refresh may be retried at once (no backoff). The backoff and the cold
  // start have their own spec (providers-cursor-failure.spec.ts).
  setCursorRefreshTimingForTesting({ graceMs: 60_000, backoffMs: 0, backoffMaxMs: 0 })
})
afterEach(async () => {
  setCursorRefreshTimingForTesting(null)
  h.mode = 'instant'
  await release()
  vi.useRealTimers()
})

describe('cursor shutdown', () => {
  it('a refresh queued behind a running one never starts after the shutdown, even if the flight is reopened', async () => {
    const a = parseAllSessions(RANGE_A, 'cursor')
    const b = parseAllSessions(RANGE_B, 'cursor') // a different period: queued behind the first parse
    await flush()
    expect(h.runs).toBe(1)
    shutdownCursorParsing()
    reopenCursorParsing() // a new server in the same process; the old queue must stay dead
    await release()
    await Promise.all([a, b])
    expect(h.runs).toBe(1)
  })

  it('no refresh starts while the flight is closed', async () => {
    shutdownCursorParsing()
    h.mode = 'instant'
    expect(await parseAllSessions(RANGE_A, 'cursor')).toEqual([])
    expect(h.runs).toBe(0)
    reopenCursorParsing()
  })
})

describe('cursor stale-while-revalidate', () => {
  it('serves the expired result at once while one refresh runs; polls during it start no new parse', async () => {
    const first = parseAllSessions(RANGE_A, 'cursor')
    await release()
    expect(sessionIds(await first)).toEqual(['s-v0'])
    expect(h.runs).toBe(1)

    h.version = 1
    vi.setSystemTime(T0 + 90_000) // past the 60 s TTL
    const second = await pollCursor() // must not wait for the gated refresh
    expect(sessionIds(second)).toEqual(['s-v0']) // stale data
    await flush()
    expect(h.runs).toBe(2) // the refresh started in the background

    for (const dt of [10_000, 20_000, 30_000]) { // the page keeps polling every 10 s
      vi.setSystemTime(T0 + 90_000 + dt)
      expect(sessionIds(await pollCursor())).toEqual(['s-v0'])
    }
    expect(h.runs).toBe(2) // single flight: still just the one refresh
    expect(h.maxActive).toBe(1)

    await release() // refresh finishes
    vi.setSystemTime(T0 + 130_000)
    expect(sessionIds(await pollCursor())).toEqual(['s-v1'])
    expect(h.runs).toBe(2)
  })

  it('a first request with nothing cached joins the one in-flight parse', async () => {
    const a = parseAllSessions(RANGE_A, 'cursor')
    const b = parseAllSessions(RANGE_A, 'all')
    await flush()
    expect(h.runs).toBe(1)
    await release()
    expect(sessionIds(await a)).toEqual(['s-v0'])
    expect(sessionIds(await b)).toEqual(['s-v0'])
    expect(h.runs).toBe(1)
  })

  it('never more than one Cursor parse in flight, even for different periods', async () => {
    const a = parseAllSessions(RANGE_A, 'cursor')
    const b = parseAllSessions(RANGE_B, 'cursor')
    await flush()
    expect(h.runs).toBe(1)
    await release()
    await Promise.all([a, b])
    expect(h.runs).toBe(2)
    expect(h.maxActive).toBe(1)
  })

  it('a failed first parse yields no Cursor data (other providers unaffected), is not cached, and retries', async () => {
    h.failNext = true
    const first = parseAllSessions(RANGE_A, 'cursor')
    await release()
    expect(await first).toEqual([]) // no throw, no unhandled rejection
    const second = parseAllSessions(RANGE_A, 'all')
    await release()
    expect(sessionIds(await second)).toEqual(['s-v0'])
    expect(h.runs).toBe(2)
  })

  it('a failed refresh keeps serving the stale result and the next poll retries', async () => {
    const first = parseAllSessions(RANGE_A, 'cursor')
    await release()
    await first
    vi.setSystemTime(T0 + 90_000)
    h.failNext = true
    expect(sessionIds(await pollCursor())).toEqual(['s-v0'])
    await release() // the refresh fails
    vi.setSystemTime(T0 + 100_000)
    expect(sessionIds(await pollCursor())).toEqual(['s-v0'])
    await flush()
    expect(h.runs).toBe(3) // retried
  })

  it('other providers keep the old behaviour: an expired result is awaited, not served stale', async () => {
    h.provider = 'codex'
    h.mode = 'instant'
    expect(sessionIds(await parseAllSessions(RANGE_A, 'codex'))).toEqual(['s-v0'])
    h.version = 1
    vi.setSystemTime(T0 + 90_000)
    expect(sessionIds(await parseAllSessions(RANGE_A, 'codex'))).toEqual(['s-v1'])
    expect(h.runs).toBe(2)
  })
})
