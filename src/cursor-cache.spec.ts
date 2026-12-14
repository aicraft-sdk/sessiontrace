import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCachedResults, resetCacheLogLimitForTesting, writeCachedResults } from './cursor-cache.js'
import type { ParsedProviderCall } from './providers/types.js'

const LOOKBACK = '2026-08-29T00:00:00.000Z'
const good = (id: string): ParsedProviderCall => ({
  provider: 'cursor', model: 'm', inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
  cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.5, tools: ['cursor:edit'], bashCommands: [],
  timestamp: '2026-09-10T12:00:00.000Z', speed: 'standard', deduplicationKey: id, userMessage: 'q', sessionId: 's',
})

describe('cursor results cache file', () => {
  let dir: string
  let db: string
  let cacheDir: string
  let stderr: { mockRestore(): void }
  let lines: string[] = []
  const logged = (): string[] => lines
  const cacheFile = () => join(cacheDir, 'cursor-results.json')

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 9, 3, 12))
    resetCacheLogLimitForTesting()
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-cachefile-'))
    db = join(dir, 'state.vscdb')
    cacheDir = join(dir, 'cache')
    writeFileSync(db, 'database')
    lines = []
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true })
  })
  afterEach(() => {
    vi.useRealTimers()
    stderr.mockRestore()
    try { chmodSync(cacheDir, 0o700) } catch { /* not created */ }
    rmSync(dir, { recursive: true, force: true })
  })

  it('round-trips and leaves no temp file behind (atomic rename)', async () => {
    await writeCachedResults(db, [good('a')], LOOKBACK, cacheDir)
    expect(await readCachedResults(db, LOOKBACK, cacheDir)).toEqual([good('a')])
    expect(readdirSync(cacheDir)).toEqual(['cursor-results.json'])
    expect(logged()).toEqual([])
  })

  it('a missing cache file is a quiet miss', async () => {
    expect(await readCachedResults(db, LOOKBACK, cacheDir)).toBeNull()
    expect(logged()).toEqual([])
  })

  it('a torn file (truncated JSON) is a miss and is logged once per minute, without the path', async () => {
    await writeCachedResults(db, [good('a')], LOOKBACK, cacheDir)
    writeFileSync(cacheFile(), readFileSync(cacheFile(), 'utf8').slice(0, 40))
    expect(await readCachedResults(db, LOOKBACK, cacheDir)).toBeNull()
    expect(await readCachedResults(db, LOOKBACK, cacheDir)).toBeNull()
    expect(logged()).toHaveLength(1)
    expect(logged()[0]).toMatch(/Cursor cache read/)
    expect(logged()[0]).not.toContain(dir)
    vi.setSystemTime(Date.UTC(2026, 9, 3, 12, 2))
    await readCachedResults(db, LOOKBACK, cacheDir)
    expect(logged()).toHaveLength(2)
  })

  // v4: the file is { version, entries: [...] }; the mutation damages the single cached entry (its calls array).
  const wrong: Array<[string, (c: Record<string, unknown>) => void]> = [
    ['calls is not an array', (c) => { c['calls'] = { length: 0 } }],
    ['calls is null', (c) => { c['calls'] = null }],
    ['an entry is not an object', (c) => { c['calls'] = [good('a'), 'text'] }],
    ['an entry misses a field', (c) => { c['calls'] = [{ ...good('a'), deduplicationKey: undefined }] }],
    ['an entry has a wrong typed field', (c) => { c['calls'] = [{ ...good('a'), inputTokens: '1' }] }],
    ['an entry has a non-array tools', (c) => { c['calls'] = [{ ...good('a'), tools: 'cursor:edit' }] }],
    ['an entry has a non-string tool', (c) => { c['calls'] = [{ ...good('a'), tools: [1] }] }],
    ['an entry has a bad speed', (c) => { c['calls'] = [{ ...good('a'), speed: 'warp' }] }],
  ]
  for (const [name, mutate] of wrong) {
    it(`wrong shape (${name}) is a miss, never returned as data`, async () => {
      await writeCachedResults(db, [good('a')], LOOKBACK, cacheDir)
      const cache = JSON.parse(readFileSync(cacheFile(), 'utf8')) as { entries: Array<Record<string, unknown>> }
      mutate(cache.entries[0] as Record<string, unknown>)
      writeFileSync(cacheFile(), JSON.stringify(cache))
      expect(await readCachedResults(db, LOOKBACK, cacheDir)).toBeNull()
    })
  }

  it('a write that cannot happen (EACCES: directory not writable) never throws, is logged without the path, leaves no temp file', async () => {
    mkdirSync(cacheDir, { recursive: true })
    chmodSync(cacheDir, 0o500)
    await expect(writeCachedResults(db, [good('a')], LOOKBACK, cacheDir)).resolves.toBeUndefined()
    chmodSync(cacheDir, 0o700)
    expect(readdirSync(cacheDir)).toEqual([])
    expect(logged()).toHaveLength(1)
    expect(logged()[0]).toMatch(/Cursor cache write failed \(EACCES\)/)
    expect(logged()[0]).not.toContain(dir)
  })

  it('an unreadable cache file (EACCES) is a logged miss', async () => {
    await writeCachedResults(db, [good('a')], LOOKBACK, cacheDir)
    chmodSync(cacheFile(), 0o000)
    expect(await readCachedResults(db, LOOKBACK, cacheDir)).toBeNull()
    chmodSync(cacheFile(), 0o600)
    expect(logged().join('')).toMatch(/Cursor cache read failed \(EACCES\)/)
  })

  it('a new write replaces the old file in one step', async () => {
    await writeCachedResults(db, [good('a')], LOOKBACK, cacheDir)
    writeFileSync(db, 'database, now longer')
    await writeCachedResults(db, [good('b')], LOOKBACK, cacheDir)
    expect(await readCachedResults(db, LOOKBACK, cacheDir)).toEqual([good('b')])
    expect(existsSync(cacheFile())).toBe(true)
  })
})
