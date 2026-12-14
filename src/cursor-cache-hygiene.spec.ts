import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, lutimesSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Housekeeping of cursor-results.json: stale temp files from a crash, the byte cap with multi-byte text, and file modes
// (the file holds prompt text). Real files and real directories; only `rm` can be made to fail.
const inject = vi.hoisted(() => ({ rm: null as null | NodeJS.ErrnoException }))
vi.mock('fs/promises', async (orig) => {
  const real = await orig<typeof import('fs/promises')>()
  return { ...real, rm: async (...a: Parameters<typeof real.rm>) => { if (inject.rm) throw inject.rm; return real.rm(...a) } }
})

import { readCachedResults, resetCacheLogLimitForTesting, setCursorCacheMaxBytesForTesting, writeCachedResults } from './cursor-cache.js'
import type { ParsedProviderCall } from './providers/types.js'

const FLOOR = (n: number): string => new Date(Date.UTC(2026, 7, 1 + n)).toISOString()
const call = (id: string, userMessage = 'q'): ParsedProviderCall => ({
  provider: 'cursor', model: 'm', inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
  cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.5, tools: [], bashCommands: [],
  timestamp: '2026-09-10T12:00:00.000Z', speed: 'standard', deduplicationKey: id, userMessage, sessionId: 's',
})
const HOUR = 3_600_000

describe('cursor results cache housekeeping', () => {
  let dir: string
  let db: string
  let cacheDir: string
  let lines: string[]
  let stderr: { mockRestore(): void }
  const file = () => join(cacheDir, 'cursor-results.json')
  const age = (p: string, ms: number): void => { const t = new Date(Date.now() - ms); utimesSync(p, t, t) }

  beforeEach(() => {
    resetCacheLogLimitForTesting()
    inject.rm = null
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-hygiene-'))
    db = join(dir, 'state.vscdb')
    cacheDir = join(dir, 'cache')
    writeFileSync(db, 'database')
    lines = []
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true })
  })
  afterEach(() => {
    inject.rm = null
    setCursorCacheMaxBytesForTesting(null)
    stderr.mockRestore()
    try { chmodSync(cacheDir, 0o700) } catch { /* not created */ }
    rmSync(dir, { recursive: true, force: true })
  })

  describe('stale temp files', () => {
    it('a write removes only stale cursor-results.json.<pid>.<rand>.tmp files (never a fresh one, an unrelated one or a symlink)', async () => {
      mkdirSync(cacheDir)
      const stale = join(cacheDir, 'cursor-results.json.4242.abc123.tmp')
      const fresh = join(cacheDir, 'cursor-results.json.4243.def456.tmp')
      const unrelated = join(cacheDir, 'other.json.4244.ghi789.tmp')
      const similar = join(cacheDir, 'cursor-results.json.bak')
      const wrongShape = join(cacheDir, 'cursor-results.json.notapid.xyz.tmp')
      const outside = join(dir, 'outside.txt')
      const link = join(cacheDir, 'cursor-results.json.4245.jkl012.tmp')
      for (const p of [stale, fresh, unrelated, similar, wrongShape, outside]) writeFileSync(p, 'x')
      symlinkSync(outside, link)
      const old = new Date(Date.now() - 2 * HOUR)
      lutimesSync(link, old, old) // the LINK itself is stale (utimes would only age its target): only the lstat + isFile check keeps it
      for (const p of [stale, unrelated, similar, wrongShape, outside]) age(p, 2 * HOUR)
      await writeCachedResults(db, [call('a')], FLOOR(0), cacheDir)
      expect(existsSync(stale)).toBe(false)
      for (const p of [fresh, unrelated, similar, wrongShape, outside]) expect(existsSync(p), p).toBe(true)
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expect(existsSync(outside)).toBe(true)
      expect(readdirSync(cacheDir).sort()).toEqual(['cursor-results.json', 'cursor-results.json.4243.def456.tmp', 'cursor-results.json.4245.jkl012.tmp', 'cursor-results.json.bak', 'cursor-results.json.notapid.xyz.tmp', 'other.json.4244.ghi789.tmp'])
    })

    it('a sweep failure never fails the write and is logged once a minute without a path', async () => {
      mkdirSync(cacheDir)
      const stale = join(cacheDir, 'cursor-results.json.4242.abc123.tmp')
      writeFileSync(stale, 'x')
      age(stale, 2 * HOUR)
      inject.rm = Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY' })
      await expect(writeCachedResults(db, [call('a')], FLOOR(0), cacheDir)).resolves.toBeUndefined()
      await writeCachedResults(db, [call('b')], FLOOR(1), cacheDir)
      inject.rm = null
      expect(await readCachedResults(db, FLOOR(1), cacheDir)).toEqual([call('b')])
      expect(lines.filter((l) => /Cursor cache sweep failed \(EBUSY\)/.test(l))).toHaveLength(1)
      expect(lines.join('')).not.toContain(dir)
    })
  })

  it('the byte cap counts BYTES: multi-byte text cannot reach about three times the cap', async () => {
    setCursorCacheMaxBytesForTesting(4 * 1024 * 1024)
    const cjk = String.fromCharCode(0x4e2d).repeat(1_000_000) // 1 M UTF-16 units each (2 M together, under the cap), 3 MB of UTF-8 each
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.UTC(2026, 9, 3, 12))
      await writeCachedResults(db, [call('a', cjk)], FLOOR(0), cacheDir)
      vi.setSystemTime(Date.UTC(2026, 9, 3, 12, 0, 1))
      await writeCachedResults(db, [call('b', cjk)], FLOOR(1), cacheDir) // 2 M units but 6 MB of bytes: the oldest goes
    } finally {
      vi.useRealTimers()
    }
    expect(statSync(file()).size).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toBeNull()
    expect((await readCachedResults(db, FLOOR(1), cacheDir))?.[0]?.userMessage.length).toBe(cjk.length)
  })

  describe('modes (the file holds prompt text)', () => {
    it('a fresh cache directory is 0700 and the file is 0600', async () => {
      await writeCachedResults(db, [call('a')], FLOOR(0), join(cacheDir, 'nested'))
      expect(statSync(join(cacheDir, 'nested')).mode & 0o777).toBe(0o700)
      expect(statSync(cacheDir).mode & 0o777).toBe(0o700)
      expect(statSync(join(cacheDir, 'nested', 'cursor-results.json')).mode & 0o777).toBe(0o600)
    })

    it('a pre-existing directory keeps its mode; the file is still 0600, also when replacing an older file', async () => {
      mkdirSync(cacheDir)
      chmodSync(cacheDir, 0o755)
      writeFileSync(file(), '{"version":3}', { mode: 0o644 })
      await writeCachedResults(db, [call('a')], FLOOR(0), cacheDir)
      expect(statSync(cacheDir).mode & 0o777).toBe(0o755)
      expect(statSync(file()).mode & 0o777).toBe(0o600)
      expect(await readCachedResults(db, FLOOR(0), cacheDir)).toEqual([call('a')])
    })
  })
})
