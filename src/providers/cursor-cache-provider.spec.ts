import { describe, it, expect, vi } from 'vitest'

// The cursor-results.json file as the provider module sees it: version invalidation, window mismatch and the
// v4 shape of a written entry. Real cursor-cache.js (cursor.spec.ts replaces it with a mock for its parser tests).

describe('cursor cache \u2014 CACHE_VERSION bump invalidates old caches', () => {
  it('readCachedResults returns null when cached version is old (version field missing)', async () => {
    // Write a stale cache file (version=1, old format) to a temp path
    const { writeFile, mkdir, rm } = await import('fs/promises')
    const { tmpdir } = await import('os')
    const { join } = await import('path')

    const dir = join(tmpdir(), `tokentracker-cache-test-${Date.now()}-old-version`)
    await mkdir(dir, { recursive: true })

    // Write a fake DB fingerprint file (simulating what stat would find)
    const fakeDbPath = join(dir, 'state.vscdb')
    await writeFile(fakeDbPath, 'fake-db-content', 'utf-8')

    // Write a stale cache with version=1 (old format)
    const cacheDir = join(dir, 'cache')
    await mkdir(cacheDir, { recursive: true })
    const cachePath = join(cacheDir, 'cursor-results.json')
    const { statSync } = await import('fs')
    const dbStat = statSync(fakeDbPath)
    const staleCache = {
      dbMtimeMs: dbStat.mtimeMs,
      dbSizeBytes: dbStat.size,
      calls: [{ provider: 'cursor', model: 'test', inputTokens: 1, outputTokens: 1 }],
      version: 1,  // OLD version: should be rejected
      lookbackStart: new Date(Date.now() - 7 * 86400_000).toISOString(),
    }
    await writeFile(cachePath, JSON.stringify(staleCache), 'utf-8')

    // Override cache dir via env
    const origEnv = process.env['TOKENTRACKER_CACHE_DIR']
    process.env['TOKENTRACKER_CACHE_DIR'] = cacheDir

    try {
      // Dynamic import to pick up the env override
      const mod = await import('../../src/cursor-cache.js')
      const lookback = new Date(Date.now() - 7 * 86400_000).toISOString()
      const result = await mod.readCachedResults(fakeDbPath, lookback)
      // The current format is 4: a version-1 file is a silent miss
      expect(result).toBeNull()
    } finally {
      if (origEnv === undefined) delete process.env['TOKENTRACKER_CACHE_DIR']
      else process.env['TOKENTRACKER_CACHE_DIR'] = origEnv
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('readCachedResults returns null when lookbackStart does not match cached lookbackStart', async () => {
    const { writeFile, mkdir, rm } = await import('fs/promises')
    const { tmpdir } = await import('os')
    const { join } = await import('path')

    const dir = join(tmpdir(), `tokentracker-cache-test-${Date.now()}-wrong-lookback`)
    await mkdir(dir, { recursive: true })

    const fakeDbPath = join(dir, 'state.vscdb')
    await writeFile(fakeDbPath, 'fake-db-content', 'utf-8')

    const cacheDir = join(dir, 'cache')
    await mkdir(cacheDir, { recursive: true })
    const cachePath = join(cacheDir, 'cursor-results.json')

    const fingerprint = await (await import('../../src/cursor-cache.js')).dbFingerprint(fakeDbPath)
    const differentLookback = new Date(Date.now() - 30 * 86400_000).toISOString()
    // A valid v4 entry for this database with a matching fingerprint, but for a DIFFERENT window
    const cachedData = {
      version: 5,
      entries: [{
        dbPath: fakeDbPath,
        timeFloor: differentLookback,
        fp: fingerprint,
        savedAt: Date.now(),
        calls: [],
      }],
    }
    await writeFile(cachePath, JSON.stringify(cachedData), 'utf-8')

    const origEnv = process.env['TOKENTRACKER_CACHE_DIR']
    process.env['TOKENTRACKER_CACHE_DIR'] = cacheDir

    try {
      const mod = await import('../../src/cursor-cache.js')
      const requestedLookback = new Date(Date.now() - 7 * 86400_000).toISOString()
      const result = await mod.readCachedResults(fakeDbPath, requestedLookback)
      // window mismatch: should return null, while the very same entry hits for its own window
      expect(result).toBeNull()
      expect(await mod.readCachedResults(fakeDbPath, differentLookback)).toEqual([])
    } finally {
      if (origEnv === undefined) delete process.env['TOKENTRACKER_CACHE_DIR']
      else process.env['TOKENTRACKER_CACHE_DIR'] = origEnv
      await rm(dir, { recursive: true, force: true })
    }
  })

  // Changed on purpose (approved Cursor hang fix, part C): the old requirement "never cache empty results"
  // made an unchanged database with no Cursor usage in the window re-scan itself on every poll. An empty
  // result of a SUCCESSFUL parse is now cached with the DB fingerprint; a failed parse is never written
  // (covered in cursor-cache-keys.spec.ts).
  it('writeCachedResults writes an empty result (with the DB fingerprint) into the given cache dir', async () => {
    const { writeFile, mkdir, rm, readFile } = await import('fs/promises')
    const { tmpdir } = await import('os')
    const { join } = await import('path')

    const dir = join(tmpdir(), `tokentracker-cache-test-${Date.now()}-empty-write`)
    await mkdir(dir, { recursive: true })

    const fakeDbPath = join(dir, 'state.vscdb')
    await writeFile(fakeDbPath, 'fake-db-content', 'utf-8')
    const cacheDir = join(dir, 'cache')

    try {
      const mod = await vi.importActual<typeof import('../../src/cursor-cache.js')>('../../src/cursor-cache.js')
      const lookback = '2026-08-29T00:00:00.000Z'
      await mod.writeCachedResults(fakeDbPath, [], lookback, cacheDir)
      const written = JSON.parse(await readFile(join(cacheDir, 'cursor-results.json'), 'utf-8'))
      expect(written.version).toBe(5)
      expect(written.entries).toHaveLength(1)
      expect(written.entries[0].calls).toEqual([])
      expect(written.entries[0].timeFloor).toBe(lookback)
      expect(written.entries[0].dbPath).toBe(fakeDbPath)
      expect(await mod.readCachedResults(fakeDbPath, lookback, cacheDir)).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
