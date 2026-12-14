import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openDb } from '../timeline/index/db.js'
import { ingestEvent } from '../timeline/index/ingest.js'
import type { DatabaseSyncInstance } from '../timeline/index/db.js'
import type { TimelineEvent } from '../timeline/types.js'
import { sessionTokenTotals, eventTimeRange } from './query.js'

let root: string
let dbPath: string
let db: DatabaseSyncInstance

const sample = (overrides: Partial<TimelineEvent> = {}): TimelineEvent => ({
  ts: '2026-04-27T12:00:00.000Z',
  sessionId: 'sess-1',
  projectId: '-Users-david-foo',
  cwd: '/Users/david/foo',
  hookType: 'PostToolUse',
  ...overrides,
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'holdout-query-test-'))
  dbPath = join(root, 'index.sqlite')
  db = openDb(dbPath)
})

afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

describe('sessionTokenTotals', () => {
  it('sums tokens_in + tokens_out per session within the filter window', () => {
    ingestEvent(sample({ ts: '2026-04-27T12:00:00.000Z', sessionId: 'A', toolUseId: 't1', tokens: { input: 100, output: 20 } }), db)
    ingestEvent(sample({ ts: '2026-04-27T12:00:01.000Z', sessionId: 'A', toolUseId: 't2', tokens: { input: 50, output: 10 } }), db)
    ingestEvent(sample({ ts: '2026-04-27T12:00:02.000Z', sessionId: 'B', toolUseId: 't3', tokens: { input: 200, cacheRead: 30, cacheWrite: 5, output: 40 } }), db)

    const totals = sessionTokenTotals({}, db)
    expect(totals.sort((a, b) => a - b)).toEqual([180, 275]) // A: 100+20+50+10=180, B: 200+30+5+40=275
  })

  it('respects since/until window boundaries', () => {
    ingestEvent(sample({ ts: '2026-04-27T12:00:00.000Z', sessionId: 'A', toolUseId: 't1', tokens: { input: 100, output: 20 } }), db)
    ingestEvent(sample({ ts: '2026-04-27T13:00:00.000Z', sessionId: 'A', toolUseId: 't2', tokens: { input: 999, output: 999 } }), db)

    const before = sessionTokenTotals({ until: '2026-04-27T12:30:00.000Z' }, db)
    expect(before).toEqual([120])
  })

  it('skips events with no token data', () => {
    ingestEvent(sample({ ts: '2026-04-27T12:00:00.000Z', sessionId: 'A', toolUseId: 't1', hookType: 'PreToolUse' }), db) // no tokens field
    const totals = sessionTokenTotals({}, db)
    expect(totals).toEqual([])
  })

  it('returns [] for an empty DB', () => {
    expect(sessionTokenTotals({}, db)).toEqual([])
  })
})

describe('eventTimeRange', () => {
  it('returns null/null for an empty DB', () => {
    expect(eventTimeRange(db)).toEqual({ earliest: null, latest: null })
  })

  it('returns the earliest and latest ts across all sessions', () => {
    ingestEvent(sample({ ts: '2026-04-27T10:00:00.000Z', sessionId: 'A', toolUseId: 't1' }), db)
    ingestEvent(sample({ ts: '2026-04-27T14:00:00.000Z', sessionId: 'B', toolUseId: 't2' }), db)
    ingestEvent(sample({ ts: '2026-04-27T12:00:00.000Z', sessionId: 'A', toolUseId: 't3' }), db)

    expect(eventTimeRange(db)).toEqual({
      earliest: '2026-04-27T10:00:00.000Z',
      latest: '2026-04-27T14:00:00.000Z',
    })
  })
})
