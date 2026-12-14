import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ENOSPC / EIO injected into the cache's own file system calls: a failed write must not throw, must not corrupt
// the cache file that is already there, and must not leave a temp file behind.
const inject = vi.hoisted(() => ({ writeFile: null as null | NodeJS.ErrnoException, rename: null as null | NodeJS.ErrnoException }))
vi.mock('fs/promises', async (orig) => {
  const real = await orig<typeof import('fs/promises')>()
  return {
    ...real,
    writeFile: async (...a: Parameters<typeof real.writeFile>) => { if (inject.writeFile) throw inject.writeFile; return real.writeFile(...a) },
    rename: async (...a: Parameters<typeof real.rename>) => { if (inject.rename) throw inject.rename; return real.rename(...a) },
  }
})

import { readCachedResults, resetCacheLogLimitForTesting, writeCachedResults } from './cursor-cache.js'
import type { ParsedProviderCall } from './providers/types.js'

const LOOKBACK = '2026-08-29T00:00:00.000Z'
const call = (id: string): ParsedProviderCall => ({
  provider: 'cursor', model: 'm', inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
  cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.5, tools: [], bashCommands: [],
  timestamp: '2026-09-10T12:00:00.000Z', speed: 'standard', deduplicationKey: id, userMessage: '', sessionId: 's',
})
const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: injected`), { code })

describe('cursor cache write faults', () => {
  let dir: string
  let db: string
  let cacheDir: string
  let stderr: { mockRestore(): void }
  let lines: string[] = []
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 9, 3, 12))
    resetCacheLogLimitForTesting()
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-cachefault-'))
    db = join(dir, 'state.vscdb')
    cacheDir = join(dir, 'cache')
    writeFileSync(db, 'database')
    lines = []
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true })
    inject.writeFile = null
    inject.rename = null
  })
  afterEach(() => {
    vi.useRealTimers()
    inject.writeFile = null
    inject.rename = null
    stderr.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  })

  for (const [step, code] of [['writeFile', 'ENOSPC'], ['rename', 'EIO']] as const) {
    it(`${code} during ${step}: no throw, the previous cache stays intact, no temp file, one log line`, async () => {
      await writeCachedResults(db, [call('old')], LOOKBACK, cacheDir)
      const before = readFileSync(join(cacheDir, 'cursor-results.json'), 'utf8')
      writeFileSync(db, 'database changed')
      inject[step] = errno(code)
      await expect(writeCachedResults(db, [call('new')], LOOKBACK, cacheDir)).resolves.toBeUndefined()
      inject[step] = null
      expect(readFileSync(join(cacheDir, 'cursor-results.json'), 'utf8')).toBe(before)
      expect(readdirSync(cacheDir)).toEqual(['cursor-results.json'])
      expect(lines.join('')).toContain(`Cursor cache write failed (${code})`)
      expect(await readCachedResults(db, LOOKBACK, cacheDir)).toBeNull() // old fingerprint no longer matches: a plain miss
    })
  }
})
