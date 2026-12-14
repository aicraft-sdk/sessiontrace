import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCursorWalDb, type CursorWalDb } from './__fixtures__/cursor-wal-db.js'
import { dbFingerprint, readCachedResults, writeCachedResults, type DbFingerprint } from './cursor-cache.js'
import { createCursorProvider } from './providers/cursor.js'
import { inThreadRunner, type CursorRunner } from './providers/cursor-runner.js'
import { openDatabase } from './sqlite.js'
import type { ParsedProviderCall } from './providers/types.js'

// size + mtime alone is not enough on a filesystem whose timestamps have a 1 second grain: a same-size rewrite inside
// the same second keeps both. The fingerprint therefore also carries ctime (utimes and restore tools cannot reset it),
// the inode and the device of the main file and of the -wal. These specs use REAL files: "1 second mtimes" are emulated
// by setting the main file and the -wal back to one fixed whole-second time with utimesSync after every write, so
// size and mtime are provably identical and only ctime / inode can tell the states apart.

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0)
const FROZEN = new Date(Date.UTC(2026, 9, 3, 9, 0, 0))
const FLOOR = '2026-08-30T00:00:00.000Z'
const call = (id: string): ParsedProviderCall => ({
  provider: 'cursor', model: 'm', inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
  cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0.5, tools: [], bashCommands: [],
  timestamp: '2026-09-10T12:00:00.000Z', speed: 'standard', deduplicationKey: id, userMessage: 'q', sessionId: 's',
})

describe('Cursor cache fingerprint strength (real files, 1 s mtimes)', () => {
  let dir: string
  let cacheDir: string
  let wal: CursorWalDb | null
  let parses: number
  const counting: CursorRunner = (req, signal) => { parses++; return inThreadRunner(req, signal) }
  const freeze = (path: string, only?: 'wal'): void => {
    for (const p of only === 'wal' ? [`${path}-wal`] : [path, `${path}-wal`]) {
      try { utimesSync(p, FROZEN, FROZEN) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    }
  }
  const stats = (path: string) => {
    const w = (() => { try { return statSync(`${path}-wal`) } catch { return null } })()
    return { mainSize: statSync(path).size, mainMtimeMs: statSync(path).mtimeMs, walSize: w?.size ?? null, walMtimeMs: w?.mtimeMs ?? null }
  }
  async function drain(path: string, lookbackStart?: string): Promise<ParsedProviderCall[]> {
    const provider = createCursorProvider(path, { runner: counting, cacheDir, now: () => NOW })
    const out: ParsedProviderCall[] = []
    const options = lookbackStart ? { lookbackStart } : undefined
    for await (const c of provider.createSessionParser({ path, project: 'cursor', provider: 'cursor' }, new Set(), options).parse()) out.push(c)
    return out
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-fpstrength-'))
    cacheDir = join(dir, 'cache')
    wal = null
    parses = 0
  })
  afterEach(() => {
    wal?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reports ctime, inode and device of the main file and of the -wal', async () => {
    wal = createCursorWalDb(dir)
    wal.addUsage(1)
    const fp = (await dbFingerprint(wal.path)) as DbFingerprint
    const main = statSync(wal.path)
    const w = statSync(`${wal.path}-wal`)
    expect(fp).toEqual({
      mainMtimeMs: main.mtimeMs, mainSize: main.size, mainCtimeMs: main.ctimeMs, mainIno: main.ino, mainDev: main.dev,
      walMtimeMs: w.mtimeMs, walSize: w.size, walCtimeMs: w.ctimeMs, walIno: w.ino, walDev: w.dev,
    })
  })

  it('a WAL recycled by a RESTART checkpoint and rewritten in place at the same size is not served stale', async () => {
    wal = createCursorWalDb(dir)
    for (const n of [1, 2, 3]) wal.addUsage(n)
    wal.checkpoint('RESTART') // main updated, the -wal keeps its size and is overwritten from its start by the next commit
    freeze(wal.path)
    expect(await drain(wal.path)).toHaveLength(3)
    const before = stats(wal.path)
    wal.addUsage(4)
    freeze(wal.path, 'wal') // the main file is not touched at all: only the -wal's ctime differs
    expect(stats(wal.path)).toEqual(before) // precondition: size AND mtime of both files are unchanged, so only ctime can tell
    expect(await drain(wal.path)).toHaveLength(4)
    expect(parses).toBe(2)
  })

  it('a same-size row delete in a DELETE-journal database (no -wal) is not served stale', async () => {
    wal = createCursorWalDb(dir, 'state.vscdb', 'delete')
    for (const n of [1, 2, 3]) wal.addUsage(n)
    freeze(wal.path)
    expect(await drain(wal.path)).toHaveLength(3)
    const before = stats(wal.path)
    wal.deleteUsage(2)
    freeze(wal.path)
    expect(stats(wal.path)).toEqual(before) // precondition: the main file kept its size and mtime
    expect(before.walSize).toBeNull()
    expect(await drain(wal.path)).toHaveLength(2)
  })

  it('a replace-with-copy with the same size and preserved mtime is a miss (new inode)', async () => {
    const db = join(dir, 'state.vscdb')
    writeFileSync(db, 'identical content')
    utimesSync(db, FROZEN, FROZEN)
    await writeCachedResults(db, [call('a')], FLOOR, cacheDir)
    expect(await readCachedResults(db, FLOOR, cacheDir)).toEqual([call('a')])
    const before = statSync(db)
    const copy = join(dir, 'copy.tmp')
    copyFileSync(db, copy)
    utimesSync(copy, FROZEN, FROZEN)
    renameSync(copy, db)
    expect(statSync(db).size).toBe(before.size)
    expect(statSync(db).mtimeMs).toBe(before.mtimeMs) // precondition: size and mtime identical
    expect(statSync(db).ino).not.toBe(before.ino)
    expect(await readCachedResults(db, FLOOR, cacheDir)).toBeNull()
  })

  describe('every fingerprint field counts on its own', () => {
    it('lists exactly the ten fields', async () => {
      const db = join(dir, 'state.vscdb')
      writeFileSync(db, 'database')
      writeFileSync(`${db}-wal`, 'wal')
      const fp = (await dbFingerprint(db)) as DbFingerprint
      expect(Object.keys(fp).sort()).toEqual([
        'mainCtimeMs', 'mainDev', 'mainIno', 'mainMtimeMs', 'mainSize', 'walCtimeMs', 'walDev', 'walIno', 'walMtimeMs', 'walSize',
      ])
    })

    it('an entry whose fingerprint differs in ONE field (synthetic, others equal) is a miss; the exact one hits', async () => {
      const db = join(dir, 'state.vscdb')
      writeFileSync(db, 'database')
      writeFileSync(`${db}-wal`, 'wal')
      const fp = (await dbFingerprint(db)) as DbFingerprint
      await writeCachedResults(db, [call('exact')], FLOOR, cacheDir, fp)
      expect(await readCachedResults(db, FLOOR, cacheDir)).toEqual([call('exact')])
      for (const field of Object.keys(fp) as Array<keyof DbFingerprint>) {
        await writeCachedResults(db, [call(`only-${field}`)], FLOOR, cacheDir, { ...fp, [field]: (fp[field] as number) + 1 })
        expect(await readCachedResults(db, FLOOR, cacheDir), field).toBeNull()
      }
    })

    it('a WAL that exists now but not in the entry (and the reverse) is a miss', async () => {
      const db = join(dir, 'state.vscdb')
      writeFileSync(db, 'database')
      const noWal = (await dbFingerprint(db)) as DbFingerprint
      expect(noWal.walSize).toBeNull()
      await writeCachedResults(db, [call('a')], FLOOR, cacheDir, noWal)
      expect(await readCachedResults(db, FLOOR, cacheDir)).toEqual([call('a')])
      writeFileSync(`${db}-wal`, 'wal')
      expect(await readCachedResults(db, FLOOR, cacheDir)).toBeNull()
      const withWal = (await dbFingerprint(db)) as DbFingerprint
      await writeCachedResults(db, [call('b')], FLOOR, cacheDir, withWal)
      rmSync(`${db}-wal`)
      expect(await readCachedResults(db, FLOOR, cacheDir)).toBeNull()
    })

    it('an old v4 entry without the new fields is a silent miss, replaced by the next write (no crash)', async () => {
      const db = join(dir, 'state.vscdb')
      writeFileSync(db, 'database')
      const s = statSync(db)
      const legacy = { version: 4, entries: [{ dbPath: db, timeFloor: FLOOR, fp: { mainMtimeMs: s.mtimeMs, mainSize: s.size, walMtimeMs: null, walSize: null }, savedAt: NOW, calls: [call('old')] }] }
      mkdirSync(cacheDir, { recursive: true })
      writeFileSync(join(cacheDir, 'cursor-results.json'), JSON.stringify(legacy))
      expect(await readCachedResults(db, FLOOR, cacheDir)).toBeNull()
      await writeCachedResults(db, [call('new')], FLOOR, cacheDir)
      expect(await readCachedResults(db, FLOOR, cacheDir)).toEqual([call('new')])
    })
  })

  describe('a closed Cursor (WAL database without a -wal file)', () => {
    /** Cursor quit cleanly: the last connection closed, so the -wal and -shm are gone and the main file holds everything. */
    function closedDb(): string {
      wal = createCursorWalDb(dir)
      for (const n of [1, 2, 3]) wal.addUsage(n)
      wal.checkpoint()
      wal.close()
      expect(wal.wal()).toBeNull()
      return wal.path
    }

    it('a read-only open that creates an EMPTY -wal does not cost a second parse', async () => {
      const path = closedDb()
      expect(await drain(path)).toHaveLength(3)
      expect(stats(path).walSize === null || stats(path).walSize === 0).toBe(true) // the open may leave an empty -wal behind
      expect(await drain(path)).toHaveLength(3)
      expect(await drain(path)).toHaveLength(3)
      expect(parses).toBe(1)
    })

    it('alternating two windows takes exactly two parses', async () => {
      const path = closedDb()
      const old = new Date(NOW - 100 * 86_400_000).toISOString()
      for (let i = 0; i < 3; i++) {
        expect(await drain(path)).toHaveLength(3)
        expect(await drain(path, old)).toHaveLength(3)
      }
      expect(parses).toBe(2)
    })

    it('a zero-size -wal is the same state as no -wal (it holds no frames); a non-empty one is not', async () => {
      const db = join(dir, 'state.vscdb')
      writeFileSync(db, 'database')
      const noWal = (await dbFingerprint(db)) as DbFingerprint
      await writeCachedResults(db, [call('a')], FLOOR, cacheDir, noWal)
      writeFileSync(`${db}-wal`, '')
      expect(await dbFingerprint(db)).toEqual(noWal)
      expect(await readCachedResults(db, FLOOR, cacheDir)).toEqual([call('a')])
      writeFileSync(`${db}-wal`, 'x')
      expect(await readCachedResults(db, FLOOR, cacheDir)).toBeNull()
    })
  })

  describe('documented cost', () => {
    it('a read-only open and a read of the -shm do not change the fingerprint', async () => {
      wal = createCursorWalDb(dir)
      for (const n of [1, 2]) wal.addUsage(n)
      const before = await dbFingerprint(wal.path)
      const reader = openDatabase(wal.path)
      reader.query('SELECT count(*) AS n FROM cursorDiskKV')
      reader.close()
      utimesSync(`${wal.path}-shm`, new Date(), new Date()) // even a touch of the shared-memory index
      expect(await dbFingerprint(wal.path)).toEqual(before)
    })

    it('a passive checkpoint (main file changes, rows identical) costs exactly one re-parse, then it is stable', async () => {
      wal = createCursorWalDb(dir)
      for (const n of [1, 2, 3]) wal.addUsage(n)
      expect(await drain(wal.path)).toHaveLength(3)
      expect(parses).toBe(1)
      wal.checkpoint('PASSIVE')
      expect(await drain(wal.path)).toHaveLength(3)
      expect(parses).toBe(2)
      expect(await drain(wal.path)).toHaveLength(3)
      expect(await drain(wal.path)).toHaveLength(3)
      expect(parses).toBe(2)
    })
  })
})
