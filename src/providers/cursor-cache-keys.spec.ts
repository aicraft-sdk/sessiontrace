import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeCachedResults } from '../cursor-cache.js'
import { createCursorProvider } from './cursor.js'
import { resolveTimeFloor } from './cursor-db.js'
import type { CursorRunner } from './cursor-runner.js'
import type { ParsedProviderCall } from './types.js'

const DAY = 86_400_000
const T0 = Date.UTC(2026, 9, 3, 12, 30, 45, 123)

function call(id: string): ParsedProviderCall {
  return {
    provider: 'cursor', model: 'm', inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0,
    tools: [], bashCommands: [], timestamp: '2026-09-30T10:00:00.000Z', speed: 'standard',
    deduplicationKey: id, userMessage: '', sessionId: 'c',
  }
}

describe('resolveTimeFloor', () => {
  it('floors to the UTC day so millisecond drift never changes the cache key', () => {
    const a = resolveTimeFloor(undefined, T0)
    const b = resolveTimeFloor(undefined, T0 + 7)
    expect(a).toBe(b)
    expect(a).toBe(new Date(Date.UTC(2026, 7, 29)).toISOString())
    expect(a.endsWith('T00:00:00.000Z')).toBe(true)
  })

  it('moves to the next floor only when the UTC day changes', () => {
    const endOfDay = Date.UTC(2026, 9, 3, 23, 59, 59, 999)
    expect(resolveTimeFloor(undefined, endOfDay)).not.toBe(resolveTimeFloor(undefined, endOfDay + 1))
  })

  it('uses an older lookbackStart (floored to its UTC day) and ignores a newer one', () => {
    expect(resolveTimeFloor('2026-05-04T17:00:00.000Z', T0)).toBe('2026-05-04T00:00:00.000Z')
    expect(resolveTimeFloor(new Date(T0 - DAY).toISOString(), T0)).toBe(resolveTimeFloor(undefined, T0))
  })
})

describe('cursor results cache across createParser runs', () => {
  let dir: string
  let dbPath: string
  let cacheDir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-cache-'))
    dbPath = join(dir, 'state.vscdb')
    cacheDir = join(dir, 'cache')
    writeFileSync(dbPath, 'not a real db; only its stat fingerprint matters')
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  async function drain(provider: ReturnType<typeof createCursorProvider>): Promise<ParsedProviderCall[]> {
    const out: ParsedProviderCall[] = []
    const parser = provider.createSessionParser({ path: dbPath, project: 'cursor', provider: 'cursor' }, new Set())
    for await (const c of parser.parse()) out.push(c)
    return out
  }

  function provider(runner: CursorRunner, now: () => number) {
    return createCursorProvider(dbPath, { runner, cacheDir, now })
  }

  it('serves the second run a few ms later from the cache (non-empty result)', async () => {
    let parses = 0
    const runner: CursorRunner = async () => { parses++; return { status: 'ok', calls: [call('a')] } }
    let t = T0
    const p = provider(runner, () => t)
    expect((await drain(p)).map((c) => c.deduplicationKey)).toEqual(['a'])
    t += 9
    expect((await drain(p)).map((c) => c.deduplicationKey)).toEqual(['a'])
    expect(parses).toBe(1)
  })

  it('caches an EMPTY result with the DB fingerprint so an unchanged DB never re-parses', async () => {
    let parses = 0
    const runner: CursorRunner = async () => { parses++; return { status: 'ok', calls: [] } }
    let t = T0
    const p = provider(runner, () => t)
    expect(await drain(p)).toEqual([])
    t += 9
    expect(await drain(p)).toEqual([])
    expect(parses).toBe(1)
    const file = JSON.parse(readFileSync(join(cacheDir, 'cursor-results.json'), 'utf8'))
    expect(file.entries[0].calls).toEqual([])
  })

  it('re-parses when the DB file changes', async () => {
    let parses = 0
    const runner: CursorRunner = async () => { parses++; return { status: 'ok', calls: [] } }
    const p = provider(runner, () => T0)
    await drain(p)
    writeFileSync(dbPath, 'a different size now')
    await drain(p)
    expect(parses).toBe(2)
  })

  it('never caches a failed parse (a runner error is not an empty result)', async () => {
    let parses = 0
    const runner: CursorRunner = async () => { parses++; throw new Error('boom') }
    const p = provider(runner, () => T0)
    await expect(drain(p)).rejects.toThrow('boom')
    await expect(drain(p)).rejects.toThrow('boom')
    expect(parses).toBe(2)
  })

  // The outcome table of the failure contract (PP-C2): only status 'ok' reaches the disk. The pre-seeded v4 file is a
  // valid entry for another window of the same, unchanged database, so any write would change its bytes.
  const outcomes: Array<[string, CursorRunner]> = [
    ['busy', async () => ({ status: 'busy', message: 'database is locked' })],
    ['cannot-open', async () => ({ status: 'cannot-open', message: 'unable to open database file' })],
    ['schema-mismatch', async () => ({ status: 'schema-mismatch' })],
    ['sqlite-unavailable', async () => ({ status: 'sqlite-unavailable', message: 'no node:sqlite' })],
    ['runner throw', async () => { throw new Error('boom') }],
    ['abort', async () => { throw Object.assign(new Error('Cursor parse aborted'), { name: 'AbortError' }) }],
  ]
  it('busy, cannot-open, schema-mismatch, sqlite-unavailable, runner throw and abort leave the cache file byte-identical', async () => {
    const seededFloor = new Date(Date.UTC(2026, 0, 1)).toISOString()
    await writeCachedResults(dbPath, [call('seed')], seededFloor, cacheDir)
    const file = join(cacheDir, 'cursor-results.json')
    const seeded = readFileSync(file, 'utf8')
    for (const [name, runner] of outcomes) {
      const p = provider(runner, () => T0)
      await expect(drain(p), name).rejects.toThrow()
      expect(readFileSync(file, 'utf8'), name).toBe(seeded)
    }
  })

  it('fingerprint failure (non-ENOENT wal stat) parses and writes nothing', async () => {
    symlinkSync(`${dbPath}-wal`, `${dbPath}-wal`) // a self-referencing link: stat fails with ELOOP, not ENOENT
    let parses = 0
    const runner: CursorRunner = async () => { parses++; return { status: 'ok', calls: [call('a')] } }
    const p = provider(runner, () => T0)
    expect((await drain(p)).map((c) => c.deduplicationKey)).toEqual(['a'])
    expect((await drain(p)).map((c) => c.deduplicationKey)).toEqual(['a'])
    expect(parses).toBe(2) // nothing could be cached
    expect(existsSync(cacheDir)).toBe(false)
  })
})
