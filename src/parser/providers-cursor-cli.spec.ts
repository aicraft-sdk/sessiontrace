import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ParsedProviderCall } from '../providers/types.js'

// One-shot commands (report, export, status, billing, optimize, validate...) call parseAllSessions with no option.
// They cannot show a "loading" state, so a cold Cursor must be awaited to completion for them (still in the worker
// thread, off the main thread), and a failure must be loud. Only the serve tracker route opts into the
// non-blocking cold start. The REAL provider path with an injected runner; HOME is a temp dir.

const T0 = Date.UTC(2026, 9, 3, 12, 0, 0)
const RANGE = { start: new Date(Date.UTC(2026, 9, 3)), end: new Date(Date.UTC(2026, 9, 3, 23, 59, 59, 999)) }
const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR'] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []

let parseAllSessions: typeof import('./providers.js').parseAllSessions
let clearSessionCache: typeof import('./providers.js').clearSessionCache
let resetCursorStateForTesting: typeof import('./providers.js').resetCursorStateForTesting
let setCursorRefreshTimingForTesting: typeof import('./providers.js').setCursorRefreshTimingForTesting
let isCursorLoading: typeof import('./providers.js').isCursorLoading
let setCursorRunnerForTesting: typeof import('../providers/cursor-worker-runner.js').setCursorRunnerForTesting
let shutdownCursorParsing: typeof import('../providers/cursor-flight.js').shutdownCursorParsing
let reopenCursorParsing: typeof import('../providers/cursor-flight.js').reopenCursorParsing
let dbPath = ''
let stderrLines: string[] = []
let stderrSpy: { mockRestore(): void }

const cursorIds = (projects: Awaited<ReturnType<typeof parseAllSessions>>) => projects.flatMap((p) => p.sessions.map((s) => s.sessionId)).filter((id) => id.startsWith('cur-'))
const flush = async () => { await new Promise<void>((r) => setTimeout(r, 40)) }
const mkTmp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); made.push(d); return d }

function call(id: string): ParsedProviderCall {
  return {
    provider: 'cursor', model: 'claude-sonnet-4-5', inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.01,
    tools: [], bashCommands: [], timestamp: '2026-10-03T10:00:00.000Z', speed: 'standard',
    deduplicationKey: `k-${id}`, userMessage: id, sessionId: `cur-${id}`,
  }
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-cli-home-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-cli-claude-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-cli-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-cli-config-')
  ;({ parseAllSessions, clearSessionCache, resetCursorStateForTesting, setCursorRefreshTimingForTesting, isCursorLoading } = await import('./providers.js'))
  ;({ setCursorRunnerForTesting } = await import('../providers/cursor-worker-runner.js'))
  ;({ shutdownCursorParsing, reopenCursorParsing } = await import('../providers/cursor-flight.js'))
  let getCursorDbPath: () => string
  ;({ getCursorDbPath } = await import('../providers/cursor.js'))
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
  writeFileSync(dbPath, 'stub database')
  clearSessionCache()
  resetCursorStateForTesting()
  rmSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'cursor-results.json'), { force: true })
  setCursorRefreshTimingForTesting({ graceMs: 20, backoffMs: 5 * 60_000, backoffMaxMs: 30 * 60_000 })
  stderrLines = []
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { stderrLines.push(String(chunk)); return true })
})
afterEach(async () => {
  stderrSpy.mockRestore()
  shutdownCursorParsing()
  reopenCursorParsing()
  setCursorRunnerForTesting(null)
  setCursorRefreshTimingForTesting(null)
  vi.useRealTimers()
  await flush()
})

describe('one-shot callers (no option) wait for a cold Cursor', () => {
  it('a parse slower than the serve grace period still ends with complete Cursor results', async () => {
    setCursorRunnerForTesting(async () => { await new Promise((r) => setTimeout(r, 300)); return { status: 'ok', calls: [call('v0'), call('v1')] } })
    const projects = await parseAllSessions(RANGE, 'cursor')
    expect(cursorIds(projects).sort()).toEqual(['cur-v0', 'cur-v1'])
    expect(isCursorLoading()).toBe(false)
  })

  it('a failing parse is loud (stderr names the reason), shows no Cursor data and is not presented as complete', async () => {
    setCursorRunnerForTesting(async () => ({ status: 'busy', message: 'database is locked' }))
    const projects = await parseAllSessions(RANGE, 'cursor')
    expect(cursorIds(projects)).toEqual([])
    expect(stderrLines.join('')).toMatch(/Cursor busy: .*locked/)
    expect(isCursorLoading()).toBe(false)
  })

  it('a worker crash is loud too', async () => {
    setCursorRunnerForTesting(async () => { throw new Error('Cursor worker exited with code 3') })
    expect(cursorIds(await parseAllSessions(RANGE, 'cursor'))).toEqual([])
    expect(stderrLines.join('')).toMatch(/Cursor parse-failed: Cursor worker exited with code 3/)
  })

  it('leaves no background work behind: the call settles only when the parse did', async () => {
    let finished = false
    setCursorRunnerForTesting(async () => { await new Promise((r) => setTimeout(r, 200)); finished = true; return { status: 'ok', calls: [] } })
    await parseAllSessions(RANGE, 'cursor')
    expect(finished).toBe(true)
  })
})

describe('the serve tracker route opts into the non-blocking cold start', () => {
  it('nonBlockingCursor answers within the grace period with Cursor loading, one-shot callers are not affected by it', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    setCursorRunnerForTesting(async () => { await gate; return { status: 'ok', calls: [call('v0')] } })
    const t0 = Date.now()
    // both start together: the one-shot caller must not share the serve caller's in-flight answer (it has no Cursor yet)
    const servedP = parseAllSessions(RANGE, 'cursor', { nonBlockingCursor: true })
    const oneShot = parseAllSessions(RANGE, 'cursor')
    const served = await servedP
    expect(cursorIds(served)).toEqual([])
    expect(isCursorLoading()).toBe(true)
    expect(Date.now() - t0).toBeLessThan(5000)
    await flush()
    release()
    expect(cursorIds(await oneShot)).toEqual(['cur-v0'])
  })
})
