import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openDb } from './db.js'
import { ingestEvent } from './ingest.js'
import {
  queryEvents,
  aggregateByTool,
  sessionsForRange,
} from './query.js'
import type { DatabaseSyncInstance } from './db.js'
import type { TimelineEvent } from '../types.js'

let root: string
let dbPath: string
let db: DatabaseSyncInstance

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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'query-test-'))
  dbPath = join(root, 'index.sqlite')
  db = openDb(dbPath)
  // Seed a varied dataset for filter/aggregate tests.
  ingestEvent(sample({ ts: '2026-04-27T12:00:00.000Z', sessionId: 'A', toolName: 'Bash', toolUseId: 't1' }), db)
  ingestEvent(sample({ ts: '2026-04-27T12:00:01.000Z', sessionId: 'A', toolName: 'Read', toolUseId: 't2' }), db)
  ingestEvent(sample({ ts: '2026-04-27T12:00:02.000Z', sessionId: 'A', toolName: 'Bash', toolUseId: 't3' }), db)
  ingestEvent(sample({ ts: '2026-04-27T12:00:03.000Z', sessionId: 'B', toolName: 'Bash', toolUseId: 't4', projectId: '-Users-other' }), db)
  ingestEvent(sample({ ts: '2026-04-27T12:00:04.000Z', sessionId: 'B', toolName: 'Edit', toolUseId: 't5', projectId: '-Users-other' }), db)
  ingestEvent(sample({
    ts: '2026-04-27T12:00:05.000Z', sessionId: 'A', toolName: 'Bash', toolUseId: 't6',
    hookType: 'PostToolUse', toolOutput: 'Error: command not found',
  }), db)
})

afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

describe('queryEvents', () => {
  it('filters by tool name', () => {
    const out = queryEvents({ tools: ['Bash'] }, db)
    expect(out.every((e) => e.toolName === 'Bash')).toBe(true)
    expect(out.length).toBe(4)
  })

  it('filters by since/until window', () => {
    const out = queryEvents({
      since: '2026-04-27T12:00:01.000Z',
      until: '2026-04-27T12:00:03.000Z',
    }, db)
    expect(out.length).toBe(3)
  })

  it('filters by session list', () => {
    const out = queryEvents({ sessions: ['B'] }, db)
    expect(out.length).toBe(2)
    expect(out.every((e) => e.sessionId === 'B')).toBe(true)
  })

  it('errorsOnly filter matches outputs containing "Error"', () => {
    const out = queryEvents({ errorsOnly: true }, db)
    expect(out.length).toBe(1)
    expect(out[0]!.toolUseId).toBe('t6')
  })

  it('search filter matches tool input/output substrings', () => {
    const out = queryEvents({ search: 'hosts' }, db)
    // Every event in seed has /etc/hosts in toolInput (default sample),
    // so all 6 should match.
    expect(out.length).toBe(6)
  })

  it('CRITICAL-1: LIKE wildcard % in search does NOT return all rows', () => {
    // A literal '%' in the query is a LIKE metacharacter. Without escape,
    // the pattern becomes '%%%' which matches every non-null text value.
    // With proper escaping it should match only rows that literally contain '%'.
    const out = queryEvents({ search: '%' }, db)
    // None of the seeded rows contain a literal '%' character.
    expect(out.length).toBe(0)
  })

  it('CRITICAL-1: LIKE wildcard _ in search matches only rows with literal _', () => {
    // Without escaping, '_' matches ANY single character → returns ALL rows.
    // With escaping it should only match rows that contain a literal '_'.
    // The seeded tool_input '{"file_path":"/etc/hosts"}' contains '_' in
    // the JSON key name "file_path", so all events with that toolInput match.
    // Events with toolOutput set (t6) also match if output doesn't contain '_'.
    const allRows = queryEvents({}, db)
    const outWithUnderscore = queryEvents({ search: '_' }, db)
    // Without proper escaping '_' is a wildcard matching any char → ALL rows match.
    // With escaping, only rows with literal '_' match. The seed toolInput has
    // 'file_path' which contains '_', so we expect fewer than all rows only if
    // some rows have no toolInput AND no toolOutput AND no prompt with '_'.
    // t6's toolOutput is 'Error: command not found' — no '_', but its toolInput
    // still has 'file_path', so it does match.
    // The real proof: a search for a string with NO '_' should return results,
    // while a search for '%' should return 0 (no literal '%' in data).
    // The _ test proves: count must be < allRows.length (not = allRows.length),
    // meaning '_' is treated as a literal, not a wildcard.
    // Actually all seeded rows have toolInput='{"file_path":"/etc/hosts"}' which
    // contains '_', so all 6 match. Without escaping ALL rows would also match
    // (since '_' wildcard matches any single char in any non-null field).
    // The distinguishing case: insert a row with toolInput that has NO underscore.
    const noUnderscoreInput = '{"content":"hello world"}'
    ingestEvent(sample({ ts: '2026-04-27T12:00:06.000Z', sessionId: 'C', toolName: 'Bash', toolUseId: 't7', toolInput: noUnderscoreInput, toolOutput: 'ok' }), db)
    // Now search for '_': should NOT match the new row (no '_' in input/output/prompt)
    const withExtra = queryEvents({ search: '_' }, db)
    // The new t7 row has toolInput="hello world" and toolOutput="ok" — no '_'.
    // Without proper escaping, '_' wildcard would still match 'hello world' (matches any char).
    // With escaping, t7 should NOT be in results.
    const t7match = withExtra.find(e => e.toolUseId === 't7')
    expect(t7match).toBeUndefined()
  })

  it('respects limit', () => {
    const out = queryEvents({ limit: 2 }, db)
    expect(out.length).toBe(2)
  })

  it('returns events sorted by ts ascending by default', () => {
    const out = queryEvents({}, db)
    const ts = out.map((e) => e.ts)
    const sorted = [...ts].sort()
    expect(ts).toEqual(sorted)
  })
})

describe('aggregateByTool', () => {
  it('returns count per tool name', () => {
    const out = aggregateByTool({}, db)
    const map = Object.fromEntries(out.map((r) => [r.toolName, r.count]))
    expect(map['Bash']).toBe(4)
    expect(map['Read']).toBe(1)
    expect(map['Edit']).toBe(1)
  })

  it('respects since/until window', () => {
    const out = aggregateByTool({
      since: '2026-04-27T12:00:00.000Z',
      until: '2026-04-27T12:00:01.000Z',
    }, db)
    const map = Object.fromEntries(out.map((r) => [r.toolName, r.count]))
    expect(map['Bash']).toBe(1)
    expect(map['Read']).toBe(1)
  })
})

describe('sessionsForRange', () => {
  it('returns one row per session with correct counts', () => {
    const out = sessionsForRange({}, db)
    expect(out.length).toBe(2)
    const a = out.find((r) => r.sessionId === 'A')!
    const b = out.find((r) => r.sessionId === 'B')!
    expect(a.eventCount).toBe(4)
    expect(b.eventCount).toBe(2)
    expect(a.firstTs).toBe('2026-04-27T12:00:00.000Z')
    expect(a.lastTs).toBe('2026-04-27T12:00:05.000Z')
  })

  it('honors since/until filtering', () => {
    const out = sessionsForRange({
      since: '2026-04-27T12:00:03.000Z',
      until: '2026-04-27T12:00:10.000Z',
    }, db)
    const ids = out.map((r) => r.sessionId).sort()
    expect(ids).toEqual(['A', 'B'])
    const a = out.find((r) => r.sessionId === 'A')!
    expect(a.eventCount).toBe(1) // only the t6 PostToolUse
  })
})
