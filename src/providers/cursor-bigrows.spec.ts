import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRawDb } from '../__fixtures__/raw-sqlite.js'
import { openDatabase, type SqliteDatabase } from '../sqlite.js'
import { BUBBLE_RANGE, scanBubbleRange, type BubbleScanRow } from './cursor-db.js'

// The doubt-verifier's repro: rows whose JSON holds a huge array (the real database has such bubbles). One page of
// 250 of them took 1.6-1.75 s in a single native sqlite call, which cannot be interrupted, so a SIGINT during it
// outlived the 800 ms shutdown grace. No single query may be long any more, whatever the rows hold.

const ROWS = 100
const ELEMENTS = 300_000
const FLOOR = '2026-09-01T00:00:00.000Z'
// The requirement is the 800 ms shutdown grace, with headroom. 170 ms was tuned on a fast laptop; a Linux CI runner or
// container takes ~300 ms per page of this fixture, while the old unpaged scan took 1.6 s or more.
const MAX_QUERY_MS = 600

let dir: string
let db: SqliteDatabase
let fixtureMB = 0

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tt-bigrows-'))
  const path = join(dir, 'state.vscdb')
  const raw = openRawDb(path)
  raw.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  // many JSON nodes per row (objects, not digits): the cost of an extraction grows with the node count
  const arr = '[' + Array.from({ length: ELEMENTS }, (_, i) => `{"k":${i % 10}}`).join(',') + ']'
  const ins = raw.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
  raw.exec('BEGIN')
  for (let i = 0; i < ROWS; i++) {
    const head = JSON.stringify({ type: 2, conversationId: 'c', createdAt: '2026-09-10T12:00:00.000Z', tokenCount: { inputTokens: 5, outputTokens: 1 }, text: 'x' })
    ins.run(`bubbleId:c:${String(i).padStart(4, '0')}`, head.slice(0, -1) + `,"pad":${arr}}`)
  }
  raw.exec('COMMIT')
  raw.close()
  fixtureMB = statSync(path).size / 1048576
  db = openDatabase(path)
}, 120_000)

afterAll(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('rows with huge JSON', () => {
  it('no single query is long, and every row is still read', async () => {
    const times: number[] = []
    const timed: SqliteDatabase = {
      query: <T extends Record<string, unknown>>(sql: string, params?: unknown[]): T[] => {
        const t0 = Date.now()
        const rows = db.query<T>(sql, params)
        times.push(Date.now() - t0)
        return rows
      },
      close: () => undefined,
    }
    const rows: BubbleScanRow[] = []
    await scanBubbleRange(timed, BUBBLE_RANGE, FLOOR, (r) => rows.push(r))
    expect(fixtureMB).toBeGreaterThan(100) // the fixture really is big
    expect(rows).toHaveLength(ROWS)
    expect(Math.max(...times), `queries (ms): ${times.join(',')}`).toBeLessThan(MAX_QUERY_MS)
  }, 60_000)
})
