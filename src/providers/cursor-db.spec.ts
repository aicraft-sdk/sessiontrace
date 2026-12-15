import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRawDb, type RawDb } from '../__fixtures__/raw-sqlite.js'
import { openDatabase, type SqliteDatabase } from '../sqlite.js'
import {
  BUBBLE_RANGE, PAGE_ROWS, parseBubbles, recentComposerIds, scanBubbleRange, validateSchema, type BubbleScanRow,
} from './cursor-db.js'

const FLOOR = '2026-09-01T00:00:00.000Z'
const recent = (n: number) => new Date(Date.UTC(2026, 8, 10, 12, 0, n)).toISOString()

function bubble(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 2, conversationId: 'conv-a', createdAt: recent(1), text: 'assistant reply',
    tokenCount: { inputTokens: 100, outputTokens: 50 }, modelInfo: { modelName: 'claude-sonnet-4-5' }, ...over,
  })
}

describe('cursor-db (real node:sqlite fixture)', () => {
  let dir: string
  let path: string
  let raw: RawDb
  let db: SqliteDatabase | undefined

  const put = (key: string, value: string | Buffer) => raw.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, value)
  const reopen = () => { db?.close(); db = openDatabase(path) }
  const d = (): SqliteDatabase => db as SqliteDatabase
  /** Wraps a database and records the key-page queries, the extraction batches (as [first, last] key) and the largest result. */
  const spyDb = (inner: SqliteDatabase) => {
    const log = { keyPages: 0, maxRows: 0, batches: [] as Array<[string, string]>, db: undefined as unknown as SqliteDatabase }
    log.db = {
      query: <T extends Record<string, unknown>>(sql: string, params?: unknown[]): T[] => {
        const rows = inner.query<T>(sql, params)
        if (sql.includes('length(CAST')) { log.keyPages++; log.maxRows = Math.max(log.maxRows, rows.length) }
        else if (params && params.length === 4) log.batches.push([String(params[2]), String(params[3])])
        return rows
      },
      close: () => undefined,
    }
    return log
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-db-'))
    path = join(dir, 'state.vscdb')
    raw = openRawDb(path)
    raw.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  })
  afterEach(() => {
    try { db?.close() } catch { /* already closed */ }
    db = undefined
    try { raw.close() } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true })
  })

  describe('key range vs LIKE', () => {
    const EDGE_KEYS = [
      'bubbleId:', 'bubbleId:a:1', 'bubbleId:a:2', 'bubbleId:zz', 'bubbleId::', 'bubbleId:~',
      'bubbleId;x', 'bubbleId;', 'bubbleIdX', 'bubbleId', 'bubbleIc:a:1', 'bubbleIe:a:1', 'agentKv:blob:abc', 'composerData:a',
    ]

    it('matches exactly the keys LIKE \'bubbleId:%\' matches, including the boundary keys', async () => {
      for (const k of EDGE_KEYS) put(k, bubble({ conversationId: k }))
      reopen()
      const viaLike = d()
        .query<{ key: string }>("SELECT key FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' ORDER BY key")
        .map((r) => r.key)
      const viaRange: string[] = []
      await scanBubbleRange(d(), BUBBLE_RANGE, FLOOR, (r) => viaRange.push(r.key))
      expect(viaRange).toEqual(viaLike)
      expect(viaRange).toEqual(['bubbleId:', 'bubbleId::', 'bubbleId:a:1', 'bubbleId:a:2', 'bubbleId:zz', 'bubbleId:~'])
      expect(viaRange).not.toContain('bubbleId;x')
      expect(viaRange).not.toContain('bubbleIdX')
    })

    it('pages without losing or repeating rows across page boundaries', async () => {
      const total = PAGE_ROWS * 2 + 37
      raw.exec('BEGIN')
      for (let i = 0; i < total; i++) put(`bubbleId:c:${String(i).padStart(6, '0')}`, bubble({ conversationId: 'c' }))
      raw.exec('COMMIT')
      reopen()
      const keys: string[] = []
      let pages = 0
      await scanBubbleRange(d(), BUBBLE_RANGE, FLOOR, (r) => keys.push(r.key), async () => { pages++ })
      expect(keys).toHaveLength(total)
      expect(new Set(keys).size).toBe(total)
      expect(keys).toEqual([...keys].sort())
      expect(pages).toBe(3) // one pace after each extraction batch: two full key pages and a short one
    })

    it('bounds every query: a range whose rows all fail the time filter still takes several key pages, none longer than PAGE_ROWS', async () => {
      raw.exec('BEGIN')
      for (let i = 0; i < PAGE_ROWS * 3 + 5; i++) put(`bubbleId:c:${String(i).padStart(6, '0')}`, bubble({ createdAt: '2020-01-01T00:00:00.000Z' }))
      raw.exec('COMMIT')
      reopen()
      const log = spyDb(d())
      const rows: BubbleScanRow[] = []
      await scanBubbleRange(log.db, BUBBLE_RANGE, FLOOR, (r) => rows.push(r))
      expect(rows).toEqual([])
      expect(log.keyPages).toBe(4) // 3 full pages and a short one: no single query scans the whole range
      expect(log.maxRows).toBeLessThanOrEqual(PAGE_ROWS)
    })

    describe('byte-budgeted batches (rows with huge JSON must not make one query long)', () => {
      const pad = (n: number) => 'x'.repeat(n)
      const insertSized = (count: number, bytes: number, prefix = 'bubbleId:c:') => {
        raw.exec('BEGIN')
        for (let i = 0; i < count; i++) put(`${prefix}${String(i).padStart(4, '0')}`, bubble({ createdAt: recent(1), pad: pad(bytes) }))
        raw.exec('COMMIT')
      }
      const bytesBetween = (lo: string, hi: string): number => {
        const r = raw.prepare('SELECT sum(length(CAST(value AS BLOB))) AS n FROM cursorDiskKV WHERE key >= ? AND key <= ?').get(lo, hi) as { n: number }
        return r.n
      }

      it('splits a page into batches that stay under the byte budget and still returns every row once', async () => {
        insertSized(40, 30_000)
        reopen()
        const log = spyDb(d())
        const rows: BubbleScanRow[] = []
        await scanBubbleRange(log.db, BUBBLE_RANGE, FLOOR, (r) => rows.push(r), undefined, { byteBudget: 100_000 })
        expect(rows).toHaveLength(40)
        expect(new Set(rows.map((r) => r.key)).size).toBe(40)
        expect(log.batches.length).toBeGreaterThanOrEqual(10)
        for (const [lo, hi] of log.batches) expect(bytesBetween(lo, hi)).toBeLessThanOrEqual(100_000)
      })

      it('reads small rows as one batch per key page (the common case is two queries per page)', async () => {
        insertSized(20, 200)
        reopen()
        const log = spyDb(d())
        await scanBubbleRange(log.db, BUBBLE_RANGE, FLOOR, () => undefined)
        expect(log.keyPages).toBe(1)
        expect(log.batches).toHaveLength(1)
      })

      it('a single row above the budget is read alone, and a row above the cap is skipped, counted and never inside a batch range', async () => {
        put('bubbleId:c:0001', bubble({ createdAt: recent(1) }))
        put('bubbleId:c:0002', bubble({ createdAt: recent(2), pad: pad(60_000) })) // over the budget, under the cap
        put('bubbleId:c:0003', bubble({ createdAt: recent(3) }))
        put('bubbleId:c:0004', bubble({ createdAt: recent(4), pad: pad(200_000) })) // over the cap
        put('bubbleId:c:0005', bubble({ createdAt: recent(5) }))
        reopen()
        const log = spyDb(d())
        const rows: BubbleScanRow[] = []
        const skipped = await scanBubbleRange(log.db, BUBBLE_RANGE, FLOOR, (r) => rows.push(r), undefined, { byteBudget: 20_000, rowCap: 100_000 })
        expect(rows.map((r) => r.key)).toEqual(['bubbleId:c:0001', 'bubbleId:c:0002', 'bubbleId:c:0003', 'bubbleId:c:0005'])
        expect(skipped).toBe(1)
        expect(log.batches).toContainEqual(['bubbleId:c:0002', 'bubbleId:c:0002']) // alone
        for (const [lo, hi] of log.batches) expect(lo <= 'bubbleId:c:0004' && 'bubbleId:c:0004' <= hi).toBe(false)
      })
    })

    it('skips a row whose value is not valid JSON and counts it, instead of failing the whole scan', async () => {
      put('bubbleId:c:1', bubble({ createdAt: recent(1) }))
      put('bubbleId:c:2', '{this is not json')
      put('bubbleId:c:3', bubble({ createdAt: recent(3) }))
      reopen()
      const rows: BubbleScanRow[] = []
      const skipped = await scanBubbleRange(d(), BUBBLE_RANGE, FLOOR, (r) => rows.push(r))
      expect(rows.map((r) => r.key)).toEqual(['bubbleId:c:1', 'bubbleId:c:3'])
      expect(skipped).toBe(1)
      const stats = { skippedRows: 0 }
      const calls = await parseBubbles(d(), new Set(), FLOOR, undefined, stats)
      expect(calls.map((c) => c.timestamp)).toEqual([recent(1), recent(3)])
      expect(stats.skippedRows).toBe(1)
    })

    it('keeps user messages, replies and bubbles with tokens that are newer than the floor', async () => {
      put('bubbleId:c:1', bubble({ type: 1, tokenCount: undefined, text: 'q' }))
      put('bubbleId:c:2', bubble({ tokenCount: { inputTokens: 0, outputTokens: 0 }, type: 2 }))
      put('bubbleId:c:3', bubble())
      put('bubbleId:c:4', bubble({ createdAt: '2026-08-01T00:00:00.000Z' }))
      reopen()
      const rows: BubbleScanRow[] = []
      await scanBubbleRange(d(), BUBBLE_RANGE, FLOOR, (r) => rows.push(r))
      expect(rows.map((r) => r.key)).toEqual(['bubbleId:c:1', 'bubbleId:c:2', 'bubbleId:c:3'])
    })
  })

  describe('validateSchema', () => {
    it('is true for a table with no bubbles and false without the table', () => {
      reopen()
      expect(validateSchema(d())).toBe(true)
      const empty = join(dir, 'empty.vscdb')
      openRawDb(empty).close()
      const other = openDatabase(empty)
      expect(validateSchema(other)).toBe(false)
      other.close()
    })
  })

  describe('parseBubbles', () => {
    it('turns bubbles into calls with the paired user question, no cost and the raw model', async () => {
      put('bubbleId:conv-a:1', bubble({ type: 1, tokenCount: undefined, text: 'why is it slow?', createdAt: recent(1) }))
      put('bubbleId:conv-a:2', bubble({ createdAt: recent(2), codeBlocks: [{ languageId: 'ts' }, { languageId: 'plaintext' }] }))
      put('bubbleId:conv-a:3', bubble({ createdAt: recent(3), modelInfo: { modelName: 'default' } }))
      reopen()
      const calls = await parseBubbles(d(), new Set(), FLOOR)
      expect(calls.map((c) => [c.timestamp, c.model, c.userMessage, c.tools, c.costUSD, c.sessionId])).toEqual([
        [recent(2), 'claude-sonnet-4-5', 'why is it slow? assistant reply', ['cursor:edit', 'lang:ts'], 0, 'conv-a'],
        [recent(3), 'default', 'assistant reply', [], 0, 'conv-a'],
      ])
    })

    it('coerces wrong-typed fields (valid JSON, odd types) so the calls always have the shape the cache requires', async () => {
      put('bubbleId:c:1', bubble({ conversationId: 7, createdAt: recent(1), tokenCount: { inputTokens: '100', outputTokens: '50' }, modelInfo: { modelName: 42 }, text: 99 }))
      put('bubbleId:c:2', bubble({ createdAt: recent(2), tokenCount: { inputTokens: 5, outputTokens: 1.5 } }))
      put('bubbleId:c:3', bubble({ createdAt: recent(3), tokenCount: { inputTokens: -5, outputTokens: 1 } })) // negative: dropped
      put('bubbleId:c:4', bubble({ createdAt: recent(4), tokenCount: { inputTokens: 10, outputTokens: 'lots' } })) // NaN: dropped, counted
      put('bubbleId:c:5', `{"type":2,"conversationId":"big","createdAt":"${recent(5)}","tokenCount":{"inputTokens":1e999,"outputTokens":1}}`) // not finite
      reopen()
      const stats = { skippedRows: 0 }
      const calls = await parseBubbles(d(), new Set(), FLOOR, undefined, stats)
      expect(calls.map((c) => [c.sessionId, c.inputTokens, c.outputTokens, c.model, c.userMessage])).toEqual([
        ['7', 100, 50, '42', '99'],
        ['conv-a', 5, 1.5, 'claude-sonnet-4-5', 'assistant reply'],
      ])
      for (const c of calls) {
        expect(typeof c.sessionId).toBe('string')
        expect(typeof c.inputTokens).toBe('number')
        expect(typeof c.deduplicationKey).toBe('string')
      }
      expect(stats.skippedRows).toBe(2) // the NaN and the non-finite one; the negative one is not a call (like zero tokens)
    })

    it('takes the conversation from the row key when the JSON conversationId is empty (current Cursor builds)', async () => {
      put('bubbleId:6a1f-comp:u1', bubble({ type: 1, conversationId: '', tokenCount: undefined, text: 'add a health route', createdAt: recent(1) }))
      put('bubbleId:6a1f-comp:a1', bubble({ conversationId: '', createdAt: recent(2) }))
      put('bubbleId:7b2e-comp:a2', bubble({ conversationId: undefined, createdAt: recent(3) }))
      put('bubbleId:task-call_x\nfc_y:a3', bubble({ conversationId: '', createdAt: recent(4) })) // tool-call sub-row
      reopen()
      const calls = await parseBubbles(d(), new Set(), FLOOR)
      expect(calls.map((c) => [c.sessionId, c.userMessage])).toEqual([
        ['6a1f-comp', 'add a health route assistant reply'],
        ['7b2e-comp', 'assistant reply'],
        ['unknown', 'assistant reply'],
      ])
    })

    describe('current Cursor builds (tokenCount {0,0}, empty conversationId)', () => {
      const headers = (): void => {
        raw.exec('CREATE TABLE IF NOT EXISTS composerHeaders (composerId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isSubagent INTEGER, value BLOB)')
      }
      const header = (id: string, fsPath: string, parent = ''): void => {
        headers()
        const value = JSON.stringify({ name: id, workspaceIdentifier: { uri: { fsPath } }, ...(parent ? { subagentInfo: { parentComposerId: parent } } : {}) })
        raw.prepare('INSERT INTO composerHeaders (composerId, createdAt, lastUpdatedAt, isSubagent, value) VALUES (?, ?, ?, ?, ?)')
          .run(id, Date.UTC(2026, 8, 10, 11), Date.UTC(2026, 8, 10, 13), parent ? 1 : 0, value)
      }
      const zero = { inputTokens: 0, outputTokens: 0 }
      const user = (text: string, n: number) => bubble({ type: 1, conversationId: '', tokenCount: zero, modelInfo: undefined, text, createdAt: recent(n) })
      const reply = (text: string, n: number) => bubble({ conversationId: '', tokenCount: zero, text, createdAt: recent(n) })

      it('credits the context meter once per conversation and estimates replies from their text', async () => {
        header('comp-meter', '/Users/me/work/api')
        put('composerData:comp-meter', JSON.stringify({ createdAt: Date.UTC(2026, 8, 10, 11, 30), promptTokenBreakdown: { totalUsedTokens: 42_000 } }))
        put('bubbleId:comp-meter:1', user('add a health route', 1))
        put('bubbleId:comp-meter:2', reply('x'.repeat(400), 2))
        put('bubbleId:comp-meter:3', bubble({ conversationId: '', tokenCount: zero, text: '', createdAt: recent(3) })) // a tool bubble with no text
        reopen()
        const calls = await parseBubbles(d(), new Set(), FLOOR)
        expect(calls.map((c) => [c.deduplicationKey, c.inputTokens, c.outputTokens, c.sessionId, c.project, c.costIsEstimated, c.timestamp])).toEqual([
          ['cursor:bubble:bubbleId:comp-meter:2', 0, 100, 'comp-meter', '-Users-me-work-api', true, recent(2)],
          ['cursor:composer-input:comp-meter', 42_000, 0, 'comp-meter', '-Users-me-work-api', true, new Date(Date.UTC(2026, 8, 10, 11)).toISOString()], // the header's start wins,
        ])
        expect(calls[0]!.userMessage).toBe(`add a health route ${'x'.repeat(400)}`)
        expect(calls[1]!.model).toBe('claude-sonnet-4-5') // the conversation's model
      })

      it('falls back to the context meter in contextTokensUsed, then to the prompt text', async () => {
        header('comp-ctx', '/w/a')
        put('composerData:comp-ctx', JSON.stringify({ createdAt: Date.UTC(2026, 8, 10, 11), promptTokenBreakdown: { totalUsedTokens: 0 }, contextTokensUsed: 900 }))
        put('bubbleId:comp-ctx:1', reply('ok', 1))
        header('comp-text', '/w/b')
        put('bubbleId:comp-text:1', user('p'.repeat(80), 2))
        put('bubbleId:comp-text:2', reply('r'.repeat(40), 3))
        reopen()
        const calls = await parseBubbles(d(), new Set(), FLOOR)
        const byKey = new Map(calls.map((c) => [c.deduplicationKey, c]))
        expect(byKey.get('cursor:composer-input:comp-ctx')?.inputTokens).toBe(900)
        expect(byKey.get('cursor:bubble:bubbleId:comp-text:2')).toMatchObject({ inputTokens: 20, outputTokens: 10, costIsEstimated: true, project: '-w-b' })
        expect([...byKey.keys()].filter((k) => k.startsWith('cursor:composer-input:'))).toEqual(['cursor:composer-input:comp-ctx'])
      })

      it("counts a subagent conversation in its parent's session and project", async () => {
        header('root', '/Users/me/app')
        header('sub', '', 'root')
        put('bubbleId:root:1', reply('root reply', 1))
        put('bubbleId:sub:1', reply('sub reply', 2))
        reopen()
        const calls = await parseBubbles(d(), new Set(), FLOOR)
        expect(calls.map((c) => [c.sessionId, c.project])).toEqual([['root', '-Users-me-app'], ['root', '-Users-me-app']])
      })

      it('estimates nothing for a conversation that has real token counts (older builds)', async () => {
        header('old', '/w/old')
        put('composerData:old', JSON.stringify({ createdAt: Date.UTC(2026, 8, 10, 11), contextTokensUsed: 5000 }))
        put('bubbleId:old:1', bubble({ conversationId: '', createdAt: recent(1) }))
        put('bubbleId:old:2', reply('a status bubble', 2))
        reopen()
        const calls = await parseBubbles(d(), new Set(), FLOOR)
        expect(calls.map((c) => [c.deduplicationKey, c.inputTokens, c.outputTokens, c.costIsEstimated])).toEqual([
          ['cursor:bubble:bubbleId:old:1', 100, 50, undefined],
        ])
      })

      it('keys a call by its row, so counts rewritten after streaming are not counted twice', async () => {
        put('bubbleId:c:1', bubble({ tokenCount: { inputTokens: 10, outputTokens: 1 } }))
        reopen()
        const seen = new Set<string>()
        expect(await parseBubbles(d(), seen, FLOOR)).toHaveLength(1)
        put('bubbleId:c:1', bubble({ tokenCount: { inputTokens: 10, outputTokens: 80 } }))
        reopen()
        expect(await parseBubbles(d(), seen, FLOOR)).toHaveLength(0)
      })
    })

    it('dedupes through the seen set', async () => {
      put('bubbleId:conv-a:2', bubble())
      reopen()
      const seen = new Set<string>()
      expect(await parseBubbles(d(), seen, FLOOR)).toHaveLength(1)
      expect(await parseBubbles(d(), seen, FLOOR)).toHaveLength(0)
    })

    it('reads only composers updated since the floor when composerHeaders exists', async () => {
      raw.exec('CREATE TABLE composerHeaders (composerId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isSubagent INTEGER, value BLOB)')
      const ins = raw.prepare('INSERT INTO composerHeaders (composerId, createdAt, lastUpdatedAt) VALUES (?, ?, ?)')
      ins.run('new', Date.UTC(2026, 8, 9), Date.UTC(2026, 8, 12))
      ins.run('old', Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2))
      ins.run('nodate', null, null)
      put('bubbleId:new:1', bubble({ conversationId: 'new' }))
      put('bubbleId:old:1', bubble({ conversationId: 'old' }))
      put('bubbleId:nodate:1', bubble({ conversationId: 'nodate' }))
      put('bubbleId:ghost:1', bubble({ conversationId: 'ghost' }))
      reopen()
      expect(recentComposerIds(d(), Date.parse(FLOOR))?.sort()).toEqual(['new', 'nodate'])
      const calls = await parseBubbles(d(), new Set(), FLOOR)
      expect(calls.map((c) => c.sessionId).sort()).toEqual(['new', 'nodate'])
    })

    it('documented limit: a composer whose header is older than the floor is not read even with a newer bubble; every header older gives an empty result', async () => {
      raw.exec('CREATE TABLE composerHeaders (composerId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isSubagent INTEGER, value BLOB)')
      raw.prepare('INSERT INTO composerHeaders (composerId, createdAt, lastUpdatedAt) VALUES (?, ?, ?)').run('stale-header', Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2))
      put('bubbleId:stale-header:1', bubble({ conversationId: 'stale-header', createdAt: recent(5) }))
      reopen()
      expect(recentComposerIds(d(), Date.parse(FLOOR))).toEqual([])
      expect(await parseBubbles(d(), new Set(), FLOOR)).toEqual([])
    })

    it('a locked database while reading the composer index throws; any other index error falls back to the range scan', () => {
      const failing = (message: string) => ({ query: () => { throw new Error(message) }, close: () => undefined })
      expect(() => recentComposerIds(failing('database is locked'), 0)).toThrow(/locked/)
      expect(recentComposerIds(failing('no such table: composerHeaders'), 0)).toBeNull()
    })

    it('scans the whole bubble range when there is no usable composer index', async () => {
      raw.exec('CREATE TABLE composerHeaders (composerId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isSubagent INTEGER, value BLOB)')
      put('bubbleId:x:1', bubble({ conversationId: 'x' }))
      put('bubbleId:y:1', bubble({ conversationId: 'y' }))
      reopen()
      expect(recentComposerIds(d(), Date.parse(FLOOR))).toBeNull() // empty table
      expect((await parseBubbles(d(), new Set(), FLOOR)).map((c) => c.sessionId).sort()).toEqual(['x', 'y'])
    })

    it('does NOT emit calls from agentKv blobs (they carry no timestamp, so a call would be stamped "now")', async () => {
      const payload = { role: 'assistant', id: 'h1', content: [{ type: 'text', text: 'x'.repeat(4000) }] }
      put('agentKv:blob:aaaa', Buffer.from(JSON.stringify(payload), 'utf8'))
      put('agentKv:blob:bbbb', Buffer.from(JSON.stringify({ ...payload, role: 'user' }), 'utf8'))
      reopen()
      expect(await parseBubbles(d(), new Set(), FLOOR)).toEqual([])
    })
  })
})
