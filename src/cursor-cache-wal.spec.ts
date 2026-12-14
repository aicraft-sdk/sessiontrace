import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCursorWalDb, type CursorWalDb } from './__fixtures__/cursor-wal-db.js'
import { dbFingerprint } from './cursor-cache.js'
import { createCursorProvider } from './providers/cursor.js'
import { inThreadRunner, type CursorRunner } from './providers/cursor-runner.js'
import type { ParsedProviderCall } from './providers/types.js'

// REAL node:sqlite databases in WAL mode (the writer connection stays open, auto-checkpoint off): rows inserted
// after the initial checkpoint live only in the -wal file, which is exactly how Cursor's state.vscdb looks
// between its own checkpoints. Only the clock is injected; the parser and the cache are the production ones.

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0)

describe('Cursor results cache vs a WAL-mode database', () => {
  let dir: string
  let cacheDir: string
  let wal: CursorWalDb
  let parses: number
  const counting: CursorRunner = (req, signal) => { parses++; return inThreadRunner(req, signal) }

  async function drain(path = wal.path): Promise<ParsedProviderCall[]> {
    const provider = createCursorProvider(path, { runner: counting, cacheDir, now: () => NOW })
    const out: ParsedProviderCall[] = []
    for await (const c of provider.createSessionParser({ path, project: 'cursor', provider: 'cursor' }, new Set()).parse()) out.push(c)
    return out
  }

  /** Inserts one WAL-only usage row and proves the precondition: the main file is untouched, the -wal grew. */
  function insertWalOnly(n: number): void {
    const mainBefore = wal.main()
    const walBefore = wal.wal()
    wal.addUsage(n)
    expect(wal.main()).toEqual(mainBefore)
    expect((wal.wal()?.size ?? 0)).toBeGreaterThan(walBefore?.size ?? 0)
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-walcache-'))
    cacheDir = join(dir, 'cache')
    wal = createCursorWalDb(dir)
    parses = 0
  })
  afterEach(() => {
    wal.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('a WAL-only bubble becomes visible on the next parse', async () => {
    for (const n of [1, 2, 3]) wal.addUsage(n)
    wal.checkpoint()
    expect(await drain()).toHaveLength(3)
    insertWalOnly(4)
    expect(await drain()).toHaveLength(4)
    expect(parses).toBe(2)
  })

  it('a cached empty result is invalidated by a WAL-only usage row', async () => {
    wal.addUserBubble(1)
    wal.checkpoint()
    expect(await drain()).toEqual([])
    expect(await drain()).toEqual([]) // unchanged: the empty result is served from the cache
    expect(parses).toBe(1)
    insertWalOnly(2)
    expect(await drain()).toHaveLength(1)
    expect(parses).toBe(2)
  })

  it('an unchanged DB (main and wal) is a hit and does not run the runner', async () => {
    for (const n of [1, 2]) wal.addUsage(n)
    wal.checkpoint()
    insertWalOnly(3)
    expect(await drain()).toHaveLength(3)
    expect(await drain()).toHaveLength(3)
    expect(await drain()).toHaveLength(3)
    expect(parses).toBe(1)
  })

  it('a symlinked DB path sees WAL-only changes of the real file', async () => {
    const realDir = join(dir, 'real')
    mkdirSync(realDir)
    wal.close()
    wal = createCursorWalDb(realDir)
    const link = join(dir, 'link.vscdb')
    symlinkSync(wal.path, link)
    for (const n of [1, 2, 3]) wal.addUsage(n)
    wal.checkpoint()
    expect(await drain(link)).toHaveLength(3)
    insertWalOnly(4)
    expect(await drain(link)).toHaveLength(4)
    expect(parses).toBe(2)
  })

  it('PP-C1: every committed write (insert, same-size update, delete, checkpoint) changes the fingerprint', async () => {
    const ops: Array<[string, () => void]> = []
    for (let n = 1; n <= 6; n++) {
      ops.push([`insert ${n}`, () => wal.addUsage(n)])
      ops.push([`same-size rewrite ${n}`, () => wal.addUsage(n)]) // same key, same bytes: the row is replaced in place
      ops.push([`delete ${n}`, () => wal.deleteUsage(n)])
    }
    ops.push(['checkpoint', () => wal.checkpoint()])
    ops.push(['insert after checkpoint', () => wal.addUsage(9)])
    let previous = await dbFingerprint(wal.path)
    expect(previous).not.toBeNull()
    for (const [name, op] of ops) {
      op()
      const next = await dbFingerprint(wal.path)
      expect(next, name).not.toEqual(previous)
      previous = next
    }
  })
})
