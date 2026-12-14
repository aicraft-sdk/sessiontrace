import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openDb } from './db.js'
import { ingestEvent, backfillFromJsonl } from './ingest.js'
import { appendEvent } from '../store.js'
import type { TimelineEvent } from '../types.js'

let root: string
let dbPath: string
let timelineRoot: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ingest-test-'))
  dbPath = join(root, 'index.sqlite')
  timelineRoot = join(root, 'events')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const sample = (overrides: Partial<TimelineEvent> = {}): TimelineEvent => ({
  ts: '2026-04-27T12:00:00.000Z',
  sessionId: 'sess-1',
  projectId: '-Users-david-foo',
  cwd: '/Users/david/foo',
  hookType: 'PreToolUse',
  toolName: 'Read',
  toolInput: '{"file_path":"/etc/hosts"}',
  toolUseId: 'tu-1',
  ...overrides,
})

describe('ingestEvent', () => {
  it('inserts a single event', () => {
    const db = openDb(dbPath)
    ingestEvent(sample(), db)
    const count = (db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c
    expect(count).toBe(1)
    db.close()
  })

  it('round-trips columns correctly', () => {
    const db = openDb(dbPath)
    const e = sample({
      tokens: { input: 10, output: 20, cacheRead: 5, cacheWrite: 1 },
      prompt: 'hello',
    })
    ingestEvent(e, db)
    const row = db.prepare('SELECT * FROM events').get() as Record<string, unknown>
    expect(row['ts']).toBe(e.ts)
    expect(row['session_id']).toBe(e.sessionId)
    expect(row['project_id']).toBe(e.projectId)
    expect(row['hook_type']).toBe(e.hookType)
    expect(row['tool_name']).toBe(e.toolName)
    expect(row['tool_use_id']).toBe(e.toolUseId)
    db.close()
  })

  it('dedups on duplicate (session_id, hook_type, tool_use_id, ts, uuid) composite', () => {
    const db = openDb(dbPath)
    const e = sample({ uuid: 'u-1' })
    ingestEvent(e, db)
    ingestEvent(e, db) // duplicate
    const count = (db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c
    expect(count).toBe(1)
    db.close()
  })

  it('treats different timestamps as distinct rows', () => {
    const db = openDb(dbPath)
    ingestEvent(sample({ ts: '2026-04-27T12:00:00.000Z' }), db)
    ingestEvent(sample({ ts: '2026-04-27T12:00:01.000Z' }), db)
    const count = (db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c
    expect(count).toBe(2)
    db.close()
  })
})

describe('backfillFromJsonl', () => {
  it('loads events from JSONL store into SQLite and reports counts', async () => {
    // Write 3 events to the JSONL store
    await appendEvent(sample({ ts: '2026-04-27T12:00:00.000Z', toolUseId: 'a' }), timelineRoot)
    await appendEvent(sample({ ts: '2026-04-27T12:00:01.000Z', toolUseId: 'b' }), timelineRoot)
    await appendEvent(sample({ ts: '2026-04-27T12:00:02.000Z', toolUseId: 'c' }), timelineRoot)
    const db = openDb(dbPath)
    const result = await backfillFromJsonl({ root: timelineRoot, db })
    expect(result.inserted).toBe(3)
    expect(result.skipped).toBe(0)
    const count = (db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c
    expect(count).toBe(3)
    db.close()
  })

  it('is idempotent: re-running backfill skips duplicates', async () => {
    await appendEvent(sample({ ts: '2026-04-27T12:00:00.000Z', toolUseId: 'a' }), timelineRoot)
    await appendEvent(sample({ ts: '2026-04-27T12:00:01.000Z', toolUseId: 'b' }), timelineRoot)
    const db = openDb(dbPath)
    const r1 = await backfillFromJsonl({ root: timelineRoot, db })
    expect(r1.inserted).toBe(2)
    const r2 = await backfillFromJsonl({ root: timelineRoot, db })
    // Second run inserts 0 new rows and reports 2 skipped duplicates.
    expect(r2.inserted).toBe(0)
    expect(r2.skipped).toBe(2)
    db.close()
  })

  it('returns durationMs as a non-negative number', async () => {
    await appendEvent(sample(), timelineRoot)
    const db = openDb(dbPath)
    const result = await backfillFromJsonl({ root: timelineRoot, db })
    expect(typeof result.durationMs).toBe('number')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    db.close()
  })
})
