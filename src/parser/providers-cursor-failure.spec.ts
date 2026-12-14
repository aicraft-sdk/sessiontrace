import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CursorRunner } from '../providers/cursor-runner.js'
import type { ParsedProviderCall } from '../providers/types.js'

// The REAL provider path: parseAllSessions -> getProvider('cursor') -> createCursorProvider -> the default runner
// (replaced through the test seam) -> disk cache. Only the runner is fake. A failing Cursor refresh must keep the
// stale result, be reported, and not be retried inside a backoff window; a cold Cursor must never make the other
// providers wait. HOME is a temp dir; the "database" is a stub file only its fingerprint matters for.

const T0 = Date.UTC(2026, 9, 3, 12, 0, 0)
const RANGE = { start: new Date(Date.UTC(2026, 9, 3)), end: new Date(Date.UTC(2026, 9, 3, 23, 59, 59, 999)) }
const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR'] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []

let parseAllSessions: typeof import('./providers.js').parseAllSessions
let clearSessionCache: typeof import('./providers.js').clearSessionCache
let setCursorRefreshTimingForTesting: typeof import('./providers.js').setCursorRefreshTimingForTesting
let isCursorLoading: typeof import('./providers.js').isCursorLoading
let pendingCursorRefreshes: typeof import('./providers.js').pendingCursorRefreshes
let resetCursorStateForTesting: typeof import('./providers.js').resetCursorStateForTesting
let clearOuterCacheForTesting: typeof import('./providers.js').clearOuterCacheForTesting
let setCursorRunnerForTesting: typeof import('../providers/cursor-worker-runner.js').setCursorRunnerForTesting
let getCursorParseFailure: typeof import('../providers/cursor.js').getCursorParseFailure
let shutdownCursorParsing: typeof import('../providers/cursor-flight.js').shutdownCursorParsing
let reopenCursorParsing: typeof import('../providers/cursor-flight.js').reopenCursorParsing
let dbPath = ''
let dbVersion = 0

/** Waits for the background refreshes to be done (not for a fixed time: their file I/O is real, only Date is faked). */
const flush = async (maxWaitMs = 5000) => {
  for (let i = 0; i < maxWaitMs / 10 && pendingCursorRefreshes() > 0; i++) await new Promise<void>((r) => setTimeout(r, 10))
  await new Promise<void>((r) => setTimeout(r, 15))
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r))
}
const sessionIds = (projects: Awaited<ReturnType<typeof parseAllSessions>>) => projects.flatMap((p) => p.sessions.map((s) => s.sessionId))
const cursorIds = (projects: Awaited<ReturnType<typeof parseAllSessions>>) => sessionIds(projects).filter((id) => id.startsWith('cur-'))
/** A request that misses the outer 60 s result cache (as a poll after it expired does) and reaches the Cursor source. */
const pollCursor = () => { clearOuterCacheForTesting(); return parseAllSessions(RANGE, 'cursor', { nonBlockingCursor: true }) }
/** A DB change makes the disk cache a miss, as when Cursor writes to its database. */
const touchDb = () => writeFileSync(dbPath, 'stub database '.repeat(++dbVersion))

function call(id: string): ParsedProviderCall {
  return {
    provider: 'cursor', model: 'claude-sonnet-4-5', inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.01,
    tools: [], bashCommands: [], timestamp: '2026-10-03T10:00:00.000Z', speed: 'standard',
    deduplicationKey: `k-${id}`, userMessage: id, sessionId: `cur-${id}`,
  }
}

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-cf-home-')
  // One tiny Claude transcript: the "other provider" whose data must not wait for Cursor.
  const claudeDir = mkTmp('tt-cf-claude-')
  mkdirSync(join(claudeDir, 'projects', '-tmp-proj'), { recursive: true })
  const entry = (o: object) => JSON.stringify({ sessionId: 's1', timestamp: '2026-10-03T10:00:00.000Z', ...o })
  writeFileSync(join(claudeDir, 'projects', '-tmp-proj', 's1.jsonl'), [
    entry({ type: 'user', message: { role: 'user', content: 'hello' } }),
    entry({ type: 'assistant', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } } }),
  ].join('\n') + '\n')
  process.env['CLAUDE_CONFIG_DIR'] = claudeDir
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-cf-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-cf-config-')
  // Providers resolve homedir() at import time: import only after the isolation above.
  ;({ parseAllSessions, clearSessionCache, setCursorRefreshTimingForTesting, isCursorLoading, pendingCursorRefreshes, clearOuterCacheForTesting, resetCursorStateForTesting } = await import('./providers.js'))
  ;({ setCursorRunnerForTesting } = await import('../providers/cursor-worker-runner.js'))
  ;({ shutdownCursorParsing, reopenCursorParsing } = await import('../providers/cursor-flight.js'))
  let getCursorDbPath: () => string
  ;({ getCursorParseFailure, getCursorDbPath } = await import('../providers/cursor.js'))
  dbPath = getCursorDbPath()
  mkdirSync(dirname(dbPath), { recursive: true })
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  touchDb()
  clearSessionCache()
  resetCursorStateForTesting()
  rmSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'cursor-results.json'), { force: true })
  setCursorRefreshTimingForTesting({ backoffMs: 5 * 60_000, backoffMaxMs: 30 * 60_000, graceMs: 5000 })
})
afterEach(async () => {
  shutdownCursorParsing()
  reopenCursorParsing()
  setCursorRunnerForTesting(null)
  setCursorRefreshTimingForTesting(null)
  vi.useRealTimers()
  await flush()
})

/** Warms the in-memory entry with version v0, then expires the 60 s TTL. */
async function warmThenExpire(): Promise<void> {
  setCursorRunnerForTesting(async () => ({ status: 'ok', calls: [call('v0')] }))
  expect(cursorIds(await pollCursor())).toEqual(['cur-v0'])
  vi.setSystemTime(T0 + 90_000)
  touchDb()
}

describe('F1: a failing Cursor refresh keeps the stale result', () => {
  const failures: Array<[string, CursorRunner, string, RegExp]> = [
    ['worker crash', async () => { throw new Error('Cursor worker exited with code 3') }, 'parse-failed', /exited with code 3/],
    ['timeout', async () => { throw new Error('Cursor parse timed out after 600000 ms') }, 'parse-failed', /timed out/],
    ['out of memory', async () => { throw Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }) }, 'parse-failed', /memory limit/],
    ['locked database', async () => ({ status: 'busy', message: 'database is locked' }), 'busy', /locked/],
    ['unreadable file', async () => ({ status: 'cannot-open', message: 'unable to open database file' }), 'cannot-open', /unable to open/],
  ]
  for (const [name, failing, reason, message] of failures) {
    it(`${name}: stale data is still served, the failure is reported, no retry inside the backoff window, one retry after it`, async () => {
      await warmThenExpire()
      let runs = 0
      setCursorRunnerForTesting(async (req, signal) => { runs++; return failing(req, signal) })

      expect(cursorIds(await pollCursor())).toEqual(['cur-v0']) // stale, at once
      await flush()
      expect(runs).toBe(1) // the refresh ran and failed
      expect(getCursorParseFailure()?.reason).toBe(reason)
      expect(getCursorParseFailure()?.message).toMatch(message)

      for (const dt of [20_000, 120_000, 290_000]) { // polls inside the 5 minute window
        vi.setSystemTime(T0 + 90_000 + dt)
        expect(cursorIds(await pollCursor())).toEqual(['cur-v0'])
      }
      await flush()
      expect(runs).toBe(1) // never retried against the big file inside the window

      vi.setSystemTime(T0 + 90_000 + 5 * 60_000 + 1000)
      expect(cursorIds(await pollCursor())).toEqual(['cur-v0'])
      await flush()
      expect(runs).toBe(2) // one retry once the window passed
    })
  }

  it('the backoff doubles up to the maximum and a success resets it', async () => {
    setCursorRefreshTimingForTesting({ backoffMs: 1000, backoffMaxMs: 4000, graceMs: 5000 })
    await warmThenExpire()
    let runs = 0
    let fail = true
    setCursorRunnerForTesting(async () => { runs++; if (fail) throw new Error('boom'); return { status: 'ok', calls: [call('v1')] } })
    const base = T0 + 90_000
    const attempt = async (at: number): Promise<number> => {
      vi.setSystemTime(base + at)
      touchDb()
      await pollCursor()
      await flush()
      return runs
    }
    expect(await attempt(0)).toBe(1) // fails: next retry >= +1000
    expect(await attempt(900)).toBe(1)
    expect(await attempt(1100)).toBe(2) // fails: next >= 1100 + 2000
    expect(await attempt(2500)).toBe(2)
    expect(await attempt(3200)).toBe(3) // fails: next >= 3200 + 4000
    expect(await attempt(6000)).toBe(3)
    expect(await attempt(7300)).toBe(4) // fails: capped at 4000, next >= 7300 + 4000
    expect(await attempt(10_000)).toBe(4)
    fail = false
    expect(await attempt(11_400)).toBe(5) // succeeds: backoff cleared
    expect(getCursorParseFailure()).toBeUndefined()
    vi.setSystemTime(base + 11_400 + 61_000)
    touchDb()
    expect(cursorIds(await pollCursor())).toEqual(['cur-v1']) // stale v1, refreshed in the background (run 6, succeeds)
    await flush()
    expect(runs).toBe(6)
    fail = true
    vi.setSystemTime(base + 11_400 + 130_000)
    touchDb()
    await pollCursor()
    await flush()
    expect(runs).toBe(7) // fails again: a new failure starts at the base window, not at the old maximum
    vi.setSystemTime(base + 11_400 + 130_000 + 1100)
    touchDb()
    await pollCursor()
    await flush()
    expect(runs).toBe(8)
  })

  it('an abort (server closing) keeps the stale result, records no failure and applies no backoff', async () => {
    await warmThenExpire()
    let runs = 0
    setCursorRunnerForTesting(async () => { runs++; throw Object.assign(new Error('Cursor parse aborted'), { name: 'AbortError' }) })
    expect(cursorIds(await pollCursor())).toEqual(['cur-v0'])
    await flush()
    expect(getCursorParseFailure()).toBeUndefined()
    vi.setSystemTime(T0 + 90_000 + 10_000)
    expect(cursorIds(await pollCursor())).toEqual(['cur-v0'])
    await flush()
    expect(runs).toBe(2) // retried at once: nothing to back off from
  })

  it('a cold failure serves no Cursor data, is not cached as success, is not retried inside the window, then recovers', async () => {
    let runs = 0
    let fail = true
    setCursorRunnerForTesting(async () => { runs++; if (fail) throw new Error('boom'); return { status: 'ok', calls: [call('v0')] } })
    expect(cursorIds(await pollCursor())).toEqual([])
    await flush()
    expect(getCursorParseFailure()?.message).toBe('boom')
    vi.setSystemTime(T0 + 60_000)
    expect(cursorIds(await pollCursor())).toEqual([])
    await flush()
    expect(runs).toBe(1)
    fail = false
    vi.setSystemTime(T0 + 5 * 60_000 + 1000)
    touchDb()
    await pollCursor() // starts the retry (cold: may answer while loading)
    await flush()
    expect(cursorIds(await pollCursor())).toEqual(['cur-v0'])
    expect(runs).toBe(2)
  })
})

describe('R4: the backoff belongs to (database, window floor), not to a period', () => {
  const dayRange = (n: number, nowMs: number) => {
    const d = new Date(nowMs)
    return { start: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - n)), end: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999)) }
  }
  const poll = async (n: number, nowMs: number) => { clearOuterCacheForTesting(); await parseAllSessions(dayRange(n, nowMs), 'cursor', { nonBlockingCursor: true }); await flush() }

  it('five periods of an always-failing parse cost one parse; the UTC midnight rollover does not reset the backoff; a longer window has its own', async () => {
    const before = Date.UTC(2026, 9, 3, 23, 58)
    vi.setSystemTime(before)
    let runs = 0
    setCursorRunnerForTesting(async () => { runs++; throw new Error('boom') })
    for (const days of [0, 7, 26, 30, 31]) await poll(days, before) // today, week, 26d, 30days, month
    expect(runs).toBe(1)

    const after = Date.UTC(2026, 9, 4, 0, 2) // past UTC midnight, 4 minutes after the failure
    vi.setSystemTime(after)
    for (const days of [0, 7, 30]) await poll(days, after)
    expect(runs).toBe(1)

    await poll(183, after) // about six months: a different floor, its own window
    expect(runs).toBe(2)
    await poll(183, after)
    expect(runs).toBe(2)
  })
})

describe('F8: a cold Cursor never makes the other providers wait', () => {
  it('returns the other providers at once with Cursor loading, then includes Cursor once the parse completed', async () => {
    setCursorRefreshTimingForTesting({ graceMs: 20 }) // the real fs I/O of one parse is slower than this
    let release!: () => void
    let runs = 0
    const gate = new Promise<void>((r) => { release = r })
    setCursorRunnerForTesting(async () => { runs++; await gate; return { status: 'ok', calls: [call('v0')] } })

    const t0 = Date.now()
    clearOuterCacheForTesting()
    const first = await parseAllSessions(undefined, 'all', { nonBlockingCursor: true })
    expect(sessionIds(first)).toEqual(['s1']) // the Claude session is there
    expect(cursorIds(first)).toEqual([])
    expect(isCursorLoading()).toBe(true)
    expect(Date.now() - t0).toBeLessThan(5000)

    const second = await parseAllSessions(undefined, 'all', { nonBlockingCursor: true }) // same key: must not be served from the outer cache
    expect(cursorIds(second)).toEqual([])
    await flush(100) // the parse is deliberately still gated
    expect(runs).toBe(1) // single flight

    release()
    await flush()
    expect(isCursorLoading()).toBe(false)
    expect(sessionIds(await parseAllSessions(undefined, 'all', { nonBlockingCursor: true })).sort()).toEqual(['cur-v0', 's1']) // the very next request has it
  })

  it('a cold start whose parse finishes within the grace period answers with the data (disk cache hit)', async () => {
    setCursorRunnerForTesting(async () => ({ status: 'ok', calls: [call('v0')] }))
    expect(cursorIds(await parseAllSessions(undefined, 'all', { nonBlockingCursor: true }))).toEqual(['cur-v0'])
    expect(isCursorLoading()).toBe(false)
  })
})
