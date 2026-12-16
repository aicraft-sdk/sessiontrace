import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCursorProvider, getCursorDiagnostics } from './cursor.js'
import { calculateCost } from '../models.js'
import { reopenCursorParsing, shutdownCursorParsing } from './cursor-flight.js'
import type { CursorRunner } from './cursor-runner.js'
import type { ParsedProviderCall } from './types.js'

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0)

function rawCall(id: string, model = 'claude-sonnet-4-5'): ParsedProviderCall {
  return {
    provider: 'cursor', model, inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0,
    tools: [], bashCommands: [], timestamp: '2026-09-30T10:00:00.000Z', speed: 'standard',
    deduplicationKey: id, userMessage: '', sessionId: 's',
  }
}

describe('cursor provider flow (injected runner)', () => {
  let dir: string
  let dbPath: string
  let cacheDir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-flow-'))
    dbPath = join(dir, 'state.vscdb')
    cacheDir = join(dir, 'cache')
    writeFileSync(dbPath, 'x')
  })
  afterEach(() => {
    shutdownCursorParsing()
    reopenCursorParsing()
    rmSync(dir, { recursive: true, force: true })
  })

  const drain = async (runner: CursorRunner, lookbackStart?: string, seen = new Set<string>()) => {
    const p = createCursorProvider(dbPath, { runner, cacheDir, now: () => NOW })
    const out: ParsedProviderCall[] = []
    for await (const c of p.createSessionParser({ path: dbPath, project: 'cursor', provider: 'cursor' }, seen, { lookbackStart }).parse()) out.push(c)
    return out
  }

  it('prices the calls on the main thread (the worker returns costUSD 0)', async () => {
    const runner: CursorRunner = async () => ({ status: 'ok', calls: [rawCall('a'), rawCall('b', 'default')] })
    const calls = await drain(runner)
    expect(calls[0].costUSD).toBe(calculateCost('claude-sonnet-4-5', 1000, 500, 0, 0, 0))
    expect(calls[0].costUSD).toBeGreaterThan(0)
    expect(calls[1].costUSD).toBeCloseTo(1000 * 0.5e-6 + 500 * 2.5e-6, 12) // Auto: Cursor's Composer 2.5 overage rate
    expect(calls[1].costIsEstimated).toBe(true)
  })

  it('shares one run between two concurrent parses of the same window (single flight)', async () => {
    let runs = 0
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const runner: CursorRunner = async () => { runs++; await gate; return { status: 'ok', calls: [rawCall('a')] } }
    const a = drain(runner)
    const b = drain(runner)
    await new Promise((r) => setTimeout(r, 30))
    release()
    const [ra, rb] = await Promise.all([a, b])
    expect(runs).toBe(1)
    expect(ra.map((c) => c.deduplicationKey)).toEqual(['a'])
    expect(rb.map((c) => c.deduplicationKey)).toEqual(['a'])
  })

  it('a different window (older lookbackStart) is a different key', async () => {
    const seenFloors: string[] = []
    const runner: CursorRunner = async (req) => { seenFloors.push(req.timeFloor); return { status: 'ok', calls: [] } }
    await drain(runner)
    await drain(runner, '2026-05-01T08:00:00.000Z')
    expect(seenFloors).toEqual(['2026-08-29T00:00:00.000Z', '2026-05-01T00:00:00.000Z'])
  })

  it('a failed parse rejects (callers keep their stale result), the diagnostics name it, a later success clears it', async () => {
    const failing: CursorRunner = async () => { throw new Error('Cursor parse timed out after 600000 ms') }
    await expect(drain(failing)).rejects.toThrow('timed out')
    const diag = await getCursorDiagnostics(dbPath, { runner: async () => ({ status: 'ok', calls: [] }), now: () => NOW })
    expect(diag).toEqual({ reason: 'parse-failed', dbPath, message: 'Cursor parse timed out after 600000 ms' })

    expect((await drain(async () => ({ status: 'ok', calls: [rawCall('z')] }))).map((c) => c.deduplicationKey)).toEqual(['z'])
    expect(await getCursorDiagnostics(dbPath, { runner: async () => ({ status: 'ok', calls: [] }), now: () => NOW })).toEqual({ reason: 'ok', dbPath })
  })

  it('an abort (server closing) rejects quietly: it is not a provider failure to report', async () => {
    const aborting: CursorRunner = async () => { throw Object.assign(new Error('Cursor parse aborted'), { name: 'AbortError' }) }
    await expect(drain(aborting)).rejects.toMatchObject({ name: 'AbortError' })
    const diag = await getCursorDiagnostics(dbPath, { runner: async () => ({ status: 'ok', calls: [] }), now: () => NOW })
    expect(diag.reason).toBe('ok')
  })

  it('diagnostics run through the runner (never an in-thread open of the big file)', async () => {
    const kinds: string[] = []
    const runner: CursorRunner = async (req) => { kinds.push(req.kind); return { status: 'schema-mismatch' } }
    const diag = await getCursorDiagnostics(dbPath, { runner, now: () => NOW })
    expect(kinds).toEqual(['diagnose'])
    expect(diag.reason).toBe('schema-mismatch')
  })

  const outcomes: Array<[string, Awaited<ReturnType<CursorRunner>>, string, RegExp]> = [
    ['busy', { status: 'busy', message: 'database is locked' }, 'busy', /locked/],
    ['cannot-open', { status: 'cannot-open', message: 'unable to open database file' }, 'cannot-open', /unable to open/],
    ['schema-mismatch', { status: 'schema-mismatch' }, 'schema-mismatch', /not recognized/],
    ['sqlite-unavailable', { status: 'sqlite-unavailable', message: 'no node:sqlite' }, 'sqlite-unavailable', /no node:sqlite/],
  ]
  for (const [name, outcome, reason, message] of outcomes) {
    it(`a ${name} outcome rejects, is recorded with its own reason, and is never cached as an empty success`, async () => {
      let parses = 0
      const runner: CursorRunner = async () => { parses++; return outcome }
      await expect(drain(runner)).rejects.toThrow(message)
      await expect(drain(runner)).rejects.toThrow(message)
      expect(parses).toBe(2) // nothing was cached
      const diag = await getCursorDiagnostics(dbPath, { runner: async () => ({ status: 'ok', calls: [] }), now: () => NOW })
      expect(diag.reason).toBe(reason)
      expect(diag.message).toMatch(message)
    })
  }

  it('a successful parse reports skipped rows in the diagnostics', async () => {
    const runner: CursorRunner = async () => ({ status: 'ok', calls: [], skippedRows: 3 })
    await drain(runner)
    expect(await getCursorDiagnostics(dbPath, { runner, now: () => NOW })).toEqual({ reason: 'ok', dbPath, skippedRows: 3 })
  })
})
