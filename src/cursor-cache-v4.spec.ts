import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCursorWalDb, type CursorWalDb } from './__fixtures__/cursor-wal-db.js'
import { dbFingerprint, readCachedResults, resetCacheLogLimitForTesting, setCursorCacheMaxBytesForTesting, writeCachedResults, type DbFingerprint } from './cursor-cache.js'
import { createCursorProvider } from './providers/cursor.js'
import * as flight from './providers/cursor-flight.js'
import { inThreadRunner, type CursorRunner } from './providers/cursor-runner.js'
import type { ParsedProviderCall } from './providers/types.js'

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0)
const FLOOR = (n: number): string => new Date(Date.UTC(2026, 7, 1 + n)).toISOString()
const call = (id: string, userMessage = 'q'): ParsedProviderCall => ({
  provider: 'cursor', model: 'm', inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
  cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.5, tools: [], bashCommands: [],
  timestamp: '2026-09-10T12:00:00.000Z', speed: 'standard', deduplicationKey: id, userMessage, sessionId: 's',
})
const fp = (n: number): DbFingerprint => ({
  mainMtimeMs: 1000 + n, mainSize: 10 + n, mainCtimeMs: 2000 + n, mainIno: 3000 + n, mainDev: 1,
  walMtimeMs: null, walSize: null, walCtimeMs: null, walIno: null, walDev: null,
})

describe('cursor results cache v4 (file level)', () => {
  let dir: string
  let db: string
  let cacheDir: string
  let lines: string[]
  let stderr: { mockRestore(): void }
  const file = () => join(cacheDir, 'cursor-results.json')
  const entries = () => (JSON.parse(readFileSync(file(), 'utf8')) as { entries: Array<{ dbPath: string; timeFloor: string; fp: DbFingerprint; savedAt: number }> }).entries

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    resetCacheLogLimitForTesting()
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-v4-'))
    db = join(dir, 'state.vscdb')
    cacheDir = join(dir, 'cache')
    writeFileSync(db, 'database')
    lines = []
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true })
  })
  afterEach(() => {
    setCursorCacheMaxBytesForTesting(null)
    vi.useRealTimers()
    stderr.mockRestore()
    try { chmodSync(cacheDir, 0o700) } catch { /* not created */ }
    rmSync(dir, { recursive: true, force: true })
  })

  it('a 9th window evicts the oldest savedAt', async () => {
    for (let i = 0; i < 9; i++) {
      vi.setSystemTime(NOW + i * 1000)
      await writeCachedResults(db, [call(`c${i}`)], FLOOR(i), cacheDir)
    }
    expect(entries().map((e) => e.timeFloor)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(FLOOR))
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toBeNull()
    expect(await readCachedResults(db, FLOOR(8), cacheDir)).toEqual([call('c8')])
    expect(await readCachedResults(db, FLOOR(1), cacheDir)).toEqual([call('c1')])
  })

  it('a hit never rewrites the file (bytes, mtime, no temp file, no write attempt even in a read-only directory)', async () => {
    await writeCachedResults(db, [call('a')], FLOOR(0), cacheDir)
    const past = new Date(NOW - 86_400_000)
    utimesSync(file(), past, past)
    const before = { bytes: readFileSync(file(), 'utf8'), mtimeMs: statSync(file()).mtimeMs, names: readdirSync(cacheDir) }
    chmodSync(cacheDir, 0o500) // a write attempt (temp file + rename) would fail and be logged
    for (let i = 0; i < 3; i++) expect(await readCachedResults(db, FLOOR(0), cacheDir)).toEqual([call('a')])
    chmodSync(cacheDir, 0o700)
    expect({ bytes: readFileSync(file(), 'utf8'), mtimeMs: statSync(file()).mtimeMs, names: readdirSync(cacheDir) }).toEqual(before)
    expect(lines).toEqual([])
  })

  it('a v3 file is a silent miss and becomes the current version on the next write', async () => {
    mkdirSync(cacheDir, { recursive: true })
    const s = statSync(db)
    writeFileSync(file(), JSON.stringify({ dbMtimeMs: s.mtimeMs, dbSizeBytes: s.size, calls: [call('old')], version: 3, lookbackStart: FLOOR(0) }))
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toBeNull()
    expect(lines).toEqual([])
    // Even a file that claims version 3 but carries entries that would match is never served.
    const hybrid = { version: 3, entries: [{ dbPath: db, timeFloor: FLOOR(0), fp: (await dbFingerprint(db)) as DbFingerprint, savedAt: NOW, calls: [call('old')] }] }
    writeFileSync(file(), JSON.stringify(hybrid))
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toBeNull()
    await writeCachedResults(db, [call('new')], FLOOR(0), cacheDir)
    const written = JSON.parse(readFileSync(file(), 'utf8')) as { version: number; entries: unknown[] }
    expect(written.version).toBe(5)
    expect(written.entries).toHaveLength(1)
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toEqual([call('new')])
  })

  it('an entry with another fingerprint for the same db is dropped on write', async () => {
    const other = join(dir, 'other.vscdb')
    writeFileSync(other, 'another database')
    await writeCachedResults(db, [call('a')], FLOOR(0), cacheDir, fp(1))
    await writeCachedResults(other, [call('o')], FLOOR(0), cacheDir, fp(5))
    await writeCachedResults(db, [call('b')], FLOOR(1), cacheDir, fp(1)) // same fingerprint: both windows stay
    expect(entries().map((e) => [e.dbPath, e.timeFloor])).toEqual([[db, FLOOR(0)], [other, FLOOR(0)], [db, FLOOR(1)]])
    await writeCachedResults(db, [call('c')], FLOOR(2), cacheDir, fp(2)) // the db changed: its older windows are stale
    expect(entries().map((e) => [e.dbPath, e.timeFloor])).toEqual([[other, FLOOR(0)], [db, FLOOR(2)]])
  })

  it('one malformed entry is dropped, the others still hit', async () => {
    await writeCachedResults(db, [call('a')], FLOOR(0), cacheDir)
    await writeCachedResults(db, [call('b')], FLOOR(1), cacheDir)
    const cache = JSON.parse(readFileSync(file(), 'utf8')) as { entries: Array<Record<string, unknown>> }
    ;(cache.entries[0] as Record<string, unknown>)['calls'] = 'broken'
    writeFileSync(file(), JSON.stringify(cache))
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toBeNull()
    expect(await readCachedResults(db, FLOOR(1), cacheDir)).toEqual([call('b')])
    expect(lines).toHaveLength(1) // one line per minute, whatever the number of lookups
    expect(lines[0]).toMatch(/Cursor cache read failed \(unexpected shape\)/)
    expect(lines[0]).not.toContain(dir)
  })

  it('over the byte cap keeps the newest entry (and a single oversized entry stays)', async () => {
    setCursorCacheMaxBytesForTesting(4 * 1024 * 1024)
    const big = 'x'.repeat(2_500_000)
    vi.setSystemTime(NOW)
    await writeCachedResults(db, [call('a', big)], FLOOR(0), cacheDir)
    vi.setSystemTime(NOW + 1000)
    await writeCachedResults(db, [call('b', big)], FLOOR(1), cacheDir) // 5 MB together: the oldest goes
    expect(entries().map((e) => e.timeFloor)).toEqual([FLOOR(1)])
    expect(statSync(file()).size).toBeGreaterThan(2_500_000)
    expect(await readCachedResults(db, FLOOR(1), cacheDir)).toEqual([call('b', big)])
  })

  it('a SINGLE entry above the byte cap stays and hits (the cap never empties the file)', async () => {
    setCursorCacheMaxBytesForTesting(1024 * 1024)
    const big = 'x'.repeat(1_500_000)
    await writeCachedResults(db, [call('a', big)], FLOOR(0), cacheDir)
    expect(entries().map((e) => e.timeFloor)).toEqual([FLOOR(0)])
    expect(statSync(file()).size).toBeGreaterThan(1024 * 1024)
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toEqual([call('a', big)])
  })

  it('eviction follows savedAt, not write order (a clock that moved back writes older stamps later)', async () => {
    for (let i = 0; i < 8; i++) {
      vi.setSystemTime(NOW - i * 1000) // entry 7 has the OLDEST savedAt although it was written last
      await writeCachedResults(db, [call(`c${i}`)], FLOOR(i), cacheDir)
    }
    vi.setSystemTime(NOW + 1000)
    await writeCachedResults(db, [call('c8')], FLOOR(8), cacheDir)
    expect(entries().map((e) => e.timeFloor).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 8].map(FLOOR).sort())
    expect(await readCachedResults(db, FLOOR(7), cacheDir)).toBeNull()
    expect(await readCachedResults(db, FLOOR(0), cacheDir)).toEqual([call('c0')])
  })

  it('PP-C3: entries per file never exceed 8 after any write sequence', async () => {
    let seed = 12345
    const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
    const dbs = ['a', 'b', 'c'].map((n) => { const p = join(dir, `${n}.vscdb`); writeFileSync(p, n); return p })
    for (let i = 0; i < 60; i++) {
      vi.setSystemTime(NOW + i * 1000)
      await writeCachedResults(dbs[rnd(3)] as string, [call(`k${i}`)], FLOOR(rnd(12)), cacheDir, fp(rnd(3)))
      const list = entries()
      expect(list.length).toBeLessThanOrEqual(8)
      expect(new Set(list.map((e) => `${e.dbPath}|${e.timeFloor}`)).size).toBe(list.length) // one entry per (db, window)
    }
  })

  describe('dbFingerprint', () => {
    it('is stat-only: no -wal gives null wal fields, a -wal adds its size and mtime', async () => {
      expect(await dbFingerprint(db)).toMatchObject({ mainMtimeMs: statSync(db).mtimeMs, mainSize: 8, walMtimeMs: null, walSize: null, walCtimeMs: null, walIno: null, walDev: null })
      writeFileSync(`${db}-wal`, '12345')
      expect(await dbFingerprint(db)).toMatchObject({ walSize: 5, walMtimeMs: statSync(`${db}-wal`).mtimeMs })
    })

    it('is null for a missing database and for a -wal whose stat fails with anything but ENOENT', async () => {
      expect(await dbFingerprint(join(dir, 'missing.vscdb'))).toBeNull()
      symlinkSync(`${db}-wal`, `${db}-wal`) // a self-referencing link: stat fails with ELOOP
      expect(await dbFingerprint(db)).toBeNull()
    })
  })
})

describe('cursor results cache v4 (provider flow, real WAL databases)', () => {
  let dir: string
  let cacheDir: string
  let wal: CursorWalDb
  let parses: number
  const counting: CursorRunner = (req, signal) => { parses++; return inThreadRunner(req, signal) }
  const OLD = new Date(NOW - 100 * 86_400_000).toISOString()

  async function drain(runner: CursorRunner, lookbackStart?: string, dir = cacheDir): Promise<ParsedProviderCall[]> {
    const provider = createCursorProvider(wal.path, { runner, cacheDir: dir, now: () => NOW })
    const parser = provider.createSessionParser({ path: wal.path, project: 'cursor', provider: 'cursor' }, new Set(), lookbackStart ? { lookbackStart } : undefined)
    const out: ParsedProviderCall[] = []
    for await (const c of parser.parse()) out.push(c)
    return out
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-v4prov-'))
    cacheDir = join(dir, 'cache')
    wal = createCursorWalDb(dir)
    for (const n of [1, 2, 3]) wal.addUsage(n)
    wal.checkpoint()
    parses = 0
  })
  afterEach(() => {
    wal.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('alternating two floors on an unchanged DB parses each once', async () => {
    for (let i = 0; i < 3; i++) {
      expect(await drain(counting)).toHaveLength(3)
      expect(await drain(counting, OLD)).toHaveLength(3)
    }
    expect(parses).toBe(2)
  })

  it('a WAL change invalidates every window of that DB', async () => {
    await drain(counting)
    await drain(counting, OLD)
    expect(parses).toBe(2)
    wal.addUsage(4)
    expect(await drain(counting)).toHaveLength(4)
    expect(await drain(counting, OLD)).toHaveLength(4)
    expect(parses).toBe(4)
  })

  it('torn read: a write during the parse makes the next lookup miss', async () => {
    const racing: CursorRunner = async (req, signal) => {
      parses++
      const result = await inThreadRunner(req, signal) // reads the 3 rows ...
      wal.addUsage(4) // ... and Cursor writes before the parse returns
      return result
    }
    expect(await drain(racing)).toHaveLength(3)
    expect(await drain(counting)).toHaveLength(4) // the torn result was not served a second time
    expect(parses).toBe(2)
  })

  it('joined flight: a caller that joins after the WAL write stores the leader fingerprint, so the next lookup still misses', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => { release = r })
    let inserted: () => void = () => undefined
    const insertedSignal = new Promise<void>((r) => { inserted = r })
    const leaderRunner: CursorRunner = async (req, signal) => {
      parses++
      const result = await inThreadRunner(req, signal)
      wal.addUsage(4)
      inserted()
      await gate
      return result
    }
    // The leader writes into its OWN cache dir: only the joiner writes into `cacheDir`, so the stored fingerprint is
    // the joiner's alone (no race between two writers of the same file).
    const leader = drain(leaderRunner, undefined, join(dir, 'leader-cache'))
    await insertedSignal
    const joinsBefore = flight.cursorFlightJoinsForTesting()
    const joiner = drain(counting) // same key: joins the leader's flight instead of running
    // Deterministic: wait (bounded) until the flight counted the join, not for a fixed time.
    for (let i = 0; i < 500 && flight.cursorFlightJoinsForTesting() === joinsBefore; i++) await new Promise<void>((r) => setTimeout(r, 10))
    expect(flight.cursorFlightJoinsForTesting()).toBe(joinsBefore + 1)
    release()
    expect((await leader)).toHaveLength(3)
    expect((await joiner)).toHaveLength(3)
    expect(parses).toBe(1) // the joiner never ran its own runner
    expect(await drain(counting)).toHaveLength(4)
    expect(parses).toBe(2)
  })
})
