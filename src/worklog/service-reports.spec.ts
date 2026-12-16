import { describe, it, expect, afterAll } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReportReader } from './service-reports.js'
import { appendEvent, readLog, type NewEvent } from './store.js'
import { localDayBounds } from './time.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import type { ProjectRef, SourceSession } from './types.js'

const made: string[] = []
afterAll(() => {
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

const at = (h: number, m = 0) => new Date(2026, 9, 1, h, m).getTime()
const iso = (ms: number) => new Date(ms).toISOString()
const DAY = localDayBounds('2026-10-01')
const NOW = at(12)
const A: ProjectRef = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
const session = (id: string, pts: number[]): SourceSession => ({ source: 'claude', sessionId: id, project: A, title: `derived ${id}`, titleKind: 'ai-title', points: pts })

function logFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-svc-rep-'))
  made.push(dir)
  return join(dir, 'worklog', 'events.jsonl')
}

const ev = (over: Partial<NewEvent>): NewEvent => ({
  taskID: 't1', timestamp: iso(at(9)), kind: 'task.started', project: { name: 'proj-a', path: '/fx/proj-a' }, taskTitle: 'Plan the log', source: { tool: 'claude' }, ...over,
})

describe('createReportReader', () => {
  it('no log file: the report source is not found and nothing changes', async () => {
    const file = logFile()
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }))
    const sessions = [session('s1', [at(9, 10)])]
    const merged = await reader.merge(sessions, DAY, NOW)
    expect(merged.diag).toEqual({ found: false, reason: 'no report log yet (agents add entries with the sessiontrace log command)' })
    expect(merged.logProblems).toEqual([])
    expect(merged.tasks.map((t) => [t.id, t.kind, t.title])).toEqual([['claude:s1', 'derived', 'derived s1']])
    expect(merged.pointsByProject.get('/fx/proj-a')).toEqual([at(9, 10)])
    expect(await reader.status()).toEqual({ diag: merged.diag })
  })

  it('a reported task replaces the overlapping derived task and its report minutes count', async () => {
    const file = logFile()
    await appendEvent(file, ev({ summary: 'kickoff' }))
    await appendEvent(file, ev({ kind: 'task.reported', timestamp: iso(at(9, 30)), summary: 'wired the store' }))
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }))
    const merged = await reader.merge([session('s1', [at(9, 10), at(9, 40)])], DAY, NOW)
    expect(merged.tasks).toHaveLength(1)
    expect(merged.tasks[0]).toMatchObject({
      kind: 'reported', title: 'Plan the log', summary: 'wired the store', summaries: ['kickoff', 'wired the store'], sources: ['report', 'claude'],
      attributed: ['claude:s1'], status: 'Doing',
    })
    expect(merged.pointsByProject.get('/fx/proj-a')).toEqual([at(9), at(9, 10), at(9, 30), at(9, 40)])
    expect(merged.diag).toEqual({ found: true, sessions: 1, lastEventAt: iso(at(9, 30)) })
  })

  it('the reported project is resolved to its repo root through deps.probe', async () => {
    const file = logFile()
    await appendEvent(file, ev({ project: { name: 'sub', path: '/fx/proj-a/packages/sub' } }))
    const merged = await createReportReader(fixtureDeps({ reportLogFile: file })).merge([], DAY, NOW)
    expect(merged.tasks[0]!.project).toEqual(A)
  })

  it('corrupt middle line and partial tail are tolerated and reported', async () => {
    const file = logFile()
    await appendEvent(file, ev({}))
    appendFileSync(file, 'this is not json\n')
    await appendEvent(file, ev({ kind: 'task.reported', timestamp: iso(at(9, 20)), summary: 'still here' }))
    appendFileSync(file, '{"schemaVersion":1,"id":"x","taskI')
    const merged = await createReportReader(fixtureDeps({ reportLogFile: file })).merge([], DAY, NOW)
    expect(merged.tasks[0]).toMatchObject({ summary: 'still here' })
    expect(merged.logProblems).toEqual([{ line: 2, reason: 'malformed' }])
    expect(merged.diag).toMatchObject({ found: true })
    expect(merged.diag.notes).toEqual(['1 malformed line in the report log was skipped', 'a partial last line in the report log was ignored'])
  })

  it('notes entries for unknown tasks and duplicates', async () => {
    const file = logFile()
    await appendEvent(file, ev({ taskID: 'ghost', kind: 'task.reported', summary: 'x' }))
    await appendEvent(file, ev({}))
    await appendEvent(file, ev({ kind: 'task.archived', timestamp: iso(at(10)) }))
    await appendEvent(file, ev({ kind: 'task.archived', timestamp: iso(at(11)) }))
    const merged = await createReportReader(fixtureDeps({ reportLogFile: file })).merge([], DAY, NOW)
    expect(merged.diag.notes).toEqual(['1 report for an unknown task was ignored', '1 duplicate or late report entry was ignored'])
    expect(merged.tasks[0]).toMatchObject({ status: 'Done' })
  })

  it('notes an event id reused by a different entry as a conflicting id, not a duplicate', async () => {
    const file = logFile()
    const id = '33333333-3333-4333-8333-333333333333'
    await appendEvent(file, ev({ id }))
    await appendEvent(file, ev({ id, kind: 'task.archived', timestamp: iso(at(10)) }))
    const merged = await createReportReader(fixtureDeps({ reportLogFile: file })).merge([], DAY, NOW)
    expect(merged.diag.notes).toEqual(['1 report entry reused an event id of a different entry and was ignored (conflicting id)'])
  })

  it('a future-version line is counted in logProblems and noted', async () => {
    const file = logFile()
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ schemaVersion: 2, id: 'f' })}\n`)
    const merged = await createReportReader(fixtureDeps({ reportLogFile: file })).merge([], DAY, NOW)
    expect(merged.logProblems).toEqual([{ line: 1, reason: 'future-version' }])
    expect(merged.diag.notes).toEqual(['1 line in the report log was written by a newer version and was skipped'])
  })

  it('reported projects under an excluded path are dropped and counted once per project', async () => {
    const file = logFile()
    await appendEvent(file, ev({ taskID: 'x1', project: { name: 'x', path: '/fx-tmp/x' } }))
    await appendEvent(file, ev({ taskID: 'x2', project: { name: 'x', path: '/fx-tmp/x' } }))
    await appendEvent(file, ev({ taskID: 'ok' }))
    const merged = await createReportReader(fixtureDeps({ reportLogFile: file, tmpDirs: ['/fx-tmp'] })).merge([], DAY, NOW)
    expect(merged.excluded).toBe(1)
    expect(merged.tasks.map((t) => t.id)).toEqual(['report:ok'])
  })

  it('re-reads the log only when its size or mtime changed', async () => {
    const file = logFile()
    await appendEvent(file, ev({}))
    let reads = 0
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }), { read: (f) => { reads++; return readLog(f) } })
    await reader.merge([], DAY, NOW)
    await reader.merge([], DAY, NOW)
    await reader.status()
    expect(reads).toBe(1)
    await appendEvent(file, ev({ kind: 'task.reported', timestamp: iso(at(9, 5)), summary: 'more' }))
    const merged = await reader.merge([], DAY, NOW)
    expect(reads).toBe(2)
    expect(merged.tasks[0]!.summary).toBe('more')
  })

  it('a same-size rewrite within one millisecond still invalidates the cache (mtime at full precision)', async () => {
    const file = logFile()
    await appendEvent(file, ev({ summary: 'aaaa' }))
    let reads = 0
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }), { read: (f) => { reads++; return readLog(f) } })
    const t0 = 1_760_000_000.1234
    utimesSync(file, t0, t0)
    await reader.merge([], DAY, NOW)
    const text = readFileSync(file, 'utf8')
    writeFileSync(file, text.replace('aaaa', 'bbbb'))
    utimesSync(file, t0 + 0.0005, t0 + 0.0005)
    expect(statSync(file).size).toBe(text.length)
    const merged = await reader.merge([], DAY, NOW)
    expect(reads).toBe(2)
    expect(merged.tasks[0]!.summary).toBe('bbbb')
  })

  it('status reports the newest event time without a day', async () => {
    const file = logFile()
    await appendEvent(file, ev({}))
    await appendEvent(file, ev({ kind: 'task.reported', timestamp: iso(at(10, 15)), summary: 'x' }))
    const s = await createReportReader(fixtureDeps({ reportLogFile: file })).status()
    expect(s).toEqual({ diag: { found: true, lastEventAt: iso(at(10, 15)) }, lastEventAt: iso(at(10, 15)) })
  })

  it('a directory as the log is a refusal ("not a regular file"), never thrown', async () => {
    const dir = logFile()
    mkdirSync(dir, { recursive: true })
    const reader = createReportReader(fixtureDeps({ reportLogFile: dir }))
    const merged = await reader.merge([session('s1', [at(9)])], DAY, NOW)
    expect(merged.diag).toEqual({ found: false, reason: 'report log path is not a regular file' })
    expect(merged.tasks.map((t) => t.id)).toEqual(['claude:s1'])
  })
})
