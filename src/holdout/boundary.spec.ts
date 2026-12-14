import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openDb } from '../timeline/index/db.js'
import { ingestEvent } from '../timeline/index/ingest.js'
import type { DatabaseSyncInstance } from '../timeline/index/db.js'
import type { TimelineEvent } from '../timeline/types.js'
import { recordOptimizeBoundary } from '../config.js'
import { resolveBoundary, isValidCalendarDate } from './boundary.js'

let root: string
let dbPath: string
let configPath: string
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
  root = mkdtempSync(join(tmpdir(), 'holdout-boundary-test-'))
  dbPath = join(root, 'index.sqlite')
  configPath = join(root, 'config.json')
  db = openDb(dbPath)
  ingestEvent(sample({ ts: '2026-04-01T00:00:00.000Z', sessionId: 'A', toolUseId: 't1' }), db)
  ingestEvent(sample({ ts: '2026-04-30T00:00:00.000Z', sessionId: 'B', toolUseId: 't2' }), db)
})

afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

describe('resolveBoundary', () => {
  it('parses an explicit ISO --since value', async () => {
    const result = await resolveBoundary('2026-04-15T00:00:00.000Z', db, configPath)
    expect(result).toEqual({ ts: '2026-04-15T00:00:00.000Z', source: 'explicit' })
  })

  it('resolves "last-optimize" from the recorded config boundary', async () => {
    await recordOptimizeBoundary('2026-04-15T00:00:00.000Z', '/fake/settings.json', configPath)
    const result = await resolveBoundary('last-optimize', db, configPath)
    expect(result).toEqual({ ts: '2026-04-15T00:00:00.000Z', source: 'last-optimize' })
  })

  it('defaults to "last-optimize" when since is undefined', async () => {
    await recordOptimizeBoundary('2026-04-15T00:00:00.000Z', '/fake/settings.json', configPath)
    const result = await resolveBoundary(undefined, db, configPath)
    expect(result.source).toBe('last-optimize')
  })

  it('throws the exact missing-boundary message when no boundary is recorded', async () => {
    await expect(resolveBoundary('last-optimize', db, configPath)).rejects.toThrow(
      'No optimization boundary found — run `optimize --apply-settings` first, or pass `--since <ISO timestamp>`.',
    )
  })

  it('throws a usage error for an unparseable --since value before touching the database', async () => {
    await expect(resolveBoundary('not-a-date', db, configPath)).rejects.toThrow(
      'Invalid --since value "not-a-date" — must be an ISO timestamp or "last-optimize".',
    )
  })

  it('throws the exact out-of-range message when the boundary is before all recorded history', async () => {
    await expect(resolveBoundary('2020-01-01T00:00:00.000Z', db, configPath)).rejects.toThrow(
      'boundary timestamp is outside the recorded session history.',
    )
  })

  it('throws the exact out-of-range message when the boundary is after all recorded history', async () => {
    await expect(resolveBoundary('2027-01-01T00:00:00.000Z', db, configPath)).rejects.toThrow(
      'boundary timestamp is outside the recorded session history.',
    )
  })

  it('throws a no-history message when the DB has no events at all', async () => {
    const emptyDbPath = join(root, 'empty.sqlite')
    const emptyDb = openDb(emptyDbPath)
    await expect(resolveBoundary('2026-04-15T00:00:00.000Z', emptyDb, configPath)).rejects.toThrow(
      'No session history recorded yet — nothing to compare.',
    )
    emptyDb.close()
  })

  it('rejects a timezone-less date-time string instead of silently parsing it as local time', async () => {
    await expect(resolveBoundary('2026-04-15T00:00:00', db, configPath)).rejects.toThrow(
      'Invalid --since value "2026-04-15T00:00:00" — must be an ISO timestamp or "last-optimize".',
    )
  })

  it('rejects an invalid calendar date (Feb 30) instead of silently rolling over to March', async () => {
    await expect(resolveBoundary('2026-02-30T00:00:00Z', db, configPath)).rejects.toThrow(
      'Invalid --since value "2026-02-30T00:00:00Z" — must be an ISO timestamp or "last-optimize".',
    )
  })

  it('rejects a non-ISO date format', async () => {
    await expect(resolveBoundary('04/15/2026', db, configPath)).rejects.toThrow(
      'Invalid --since value "04/15/2026" — must be an ISO timestamp or "last-optimize".',
    )
  })

  it('rejects the legacy ISO-8601 end-of-day notation "T24:00:00" instead of silently rolling over to the next day', async () => {
    await expect(resolveBoundary('2026-04-15T24:00:00Z', db, configPath)).rejects.toThrow(
      'Invalid --since value "2026-04-15T24:00:00Z" — must be an ISO timestamp or "last-optimize".',
    )
  })

  it('accepts a syntactically valid two-digit calendar year (0099) instead of falsely rejecting it', () => {
    expect(isValidCalendarDate(99, 1, 1)).toBe(true)
  })
})
