import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CURSOR_CACHE_MAX_BYTES, readCachedResults, setCursorCacheMaxBytesForTesting, writeCachedResults } from './cursor-cache.js'
import { createCursorProvider } from './providers/cursor.js'
import type { CursorRunner } from './providers/cursor-runner.js'
import type { ParsedProviderCall } from './providers/types.js'

// A heavy user: tens of thousands of Cursor calls in the 6-month window. The two windows the UI alternates between
// ("all" and "month") share ONE results file; when their sum exceeded the file cap every write used to drop the OTHER
// window, so every switch re-parsed even with Cursor idle. Real provider, real cache file, realistic ~1.2 KB calls; only
// the runner is fake and the "database" is a stub file (an unchanged fingerprint).

const DAY = 86_400_000
const NOW = Date.UTC(2026, 9, 3, 12, 0, 0)
const PAD = 'u'.repeat(800)

const call = (i: number): ParsedProviderCall => ({
  provider: 'cursor', model: 'claude-sonnet-4-5', inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.01,
  tools: ['cursor:edit', 'lang:typescript'], bashCommands: [], timestamp: '2026-09-10T12:00:00.000Z', speed: 'standard',
  deduplicationKey: `cursor:conv-${Math.floor(i / 20)}:${i}`, userMessage: PAD, sessionId: `conv-${Math.floor(i / 20)}`,
})

describe('Cursor results cache for a heavy user (alternating the 6-month and the month window)', () => {
  let dir: string
  let cacheDir: string
  let db: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-heavy-'))
    cacheDir = join(dir, 'cache')
    db = join(dir, 'state.vscdb')
    writeFileSync(db, 'stub database: only its stat fingerprint matters')
  })
  afterEach(() => {
    setCursorCacheMaxBytesForTesting(null)
    rmSync(dir, { recursive: true, force: true })
  })

  it('the file cap is 128 MiB, so the two windows of a heavy user (about 80 MB at 60 000 calls) fit side by side', () => {
    expect(CURSOR_CACHE_MAX_BYTES).toBe(128 * 1024 * 1024)
  })

  it('the file stays bounded after many windows: the oldest entries go, the newest stays, never more than the cap', async () => {
    setCursorCacheMaxBytesForTesting(1024 * 1024)
    const chunk = 'x'.repeat(300_000) // about 300 KB per window
    for (let i = 0; i < 12; i++) {
      const floor = new Date(Date.UTC(2026, 7, 1 + i)).toISOString()
      await writeCachedResults(db, [{ ...call(i), userMessage: chunk }], floor, cacheDir)
      expect(statSync(join(cacheDir, 'cursor-results.json')).size).toBeLessThanOrEqual(1024 * 1024)
    }
    const newest = new Date(Date.UTC(2026, 7, 12)).toISOString()
    expect((await readCachedResults(db, newest, cacheDir))?.length).toBe(1)
    expect(await readCachedResults(db, new Date(Date.UTC(2026, 7, 1)).toISOString(), cacheDir)).toBeNull()
  })

  for (const sixMonthCalls of [24_000, 60_000]) {
    it(`${sixMonthCalls} calls per 6 months: alternating the two windows on an unchanged DB parses each once and a hit writes nothing`, async () => {
      const all = Array.from({ length: sixMonthCalls }, (_, i) => call(i))
      const month = Array.from({ length: Math.floor(sixMonthCalls / 5) }, (_, i) => call(i))
      let parses = 0
      const runner: CursorRunner = async (req) => {
        parses++
        return { status: 'ok', calls: Date.parse(req.timeFloor) < NOW - 100 * DAY ? all : month }
      }
      const provider = createCursorProvider(db, { runner, cacheDir, now: () => NOW })
      const view = async (windowName: 'all' | 'month'): Promise<number> => {
        const options = windowName === 'all' ? { lookbackStart: new Date(NOW - 180 * DAY).toISOString() } : undefined
        let n = 0
        for await (const c of provider.createSessionParser({ path: db, project: 'cursor', provider: 'cursor' }, new Set(), options).parse()) { void c; n++ }
        return n
      }
      const file = join(cacheDir, 'cursor-results.json')
      const snapshot = () => { const s = statSync(file); return { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino } }

      expect(await view('all')).toBe(sixMonthCalls)
      expect(await view('month')).toBe(month.length)
      expect(parses).toBe(2)
      const afterBothWritten = snapshot()
      for (const w of ['all', 'month', 'all', 'month'] as const) {
        expect(await view(w)).toBe(w === 'all' ? sixMonthCalls : month.length)
        expect(snapshot(), `a hit on ${w} must not touch the file`).toEqual(afterBothWritten)
      }
      expect(parses).toBe(2)
    }, 240_000)
  }
})
