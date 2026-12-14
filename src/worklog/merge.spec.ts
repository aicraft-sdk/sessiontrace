import { describe, it, expect } from 'vitest'
import { DERIVED_LIVE_MS, REPORTED_OPEN_MS, foldReports, mergeTasks, type ReportedTask } from './merge.js'
import { localDayBounds } from './time.js'
import type { ProjectRef, SourceSession, WorklogEvent } from './types.js'

const MIN = 60_000
const DAY = localDayBounds('2026-10-01')
const at = (h: number, m = 0, d = 1) => new Date(2026, 9, d, h, m).getTime()
const A: ProjectRef = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }
const B: ProjectRef = { key: '/fx/proj-b', name: 'proj-b', path: '/fx/proj-b' }
const NOW = at(12)

function event(over: Partial<WorklogEvent> & { ts: number }): WorklogEvent {
  const { ts, ...rest } = over
  return {
    schemaVersion: 1, id: `e${Math.random()}`, taskID: 't1', timestamp: new Date(ts).toISOString(), kind: 'task.reported',
    project: { name: 'proj-a', path: '/fx/proj-a' }, source: { tool: 'claude' }, ...rest,
  }
}
const started = (ts: number, over: Partial<WorklogEvent> = {}) => event({ ts, kind: 'task.started', taskTitle: 'Plan', ...over })
const reported = (ts: number, summary: string, over: Partial<WorklogEvent> = {}) => event({ ts, kind: 'task.reported', summary, ...over })
const archived = (ts: number, over: Partial<WorklogEvent> = {}) => event({ ts, kind: 'task.archived', ...over })

function session(id: string, project: ProjectRef, pts: number[], over: Partial<SourceSession> = {}): SourceSession {
  return { source: 'claude', sessionId: id, project, title: `derived ${id}`, titleKind: 'ai-title', points: pts, ...over }
}

function task(over: Partial<ReportedTask> = {}): ReportedTask {
  return {
    taskID: 't1', title: 'Reported title', summaries: ['did it'], project: A, startedAt: at(9), lastAt: at(10), status: 'Doing',
    tool: 'claude', sessionIDs: [], points: [at(9), at(10)], ...over,
  }
}

describe('foldReports', () => {
  it('folds start, reports and a later title into one task in file order', () => {
    const { tasks, notes } = foldReports([
      started(at(9), { taskTitle: 'First title', summary: 'kickoff' }),
      reported(at(9, 30), 'halfway', { taskTitle: 'Better title', source: { tool: 'claude', sessionID: 's-1' } }),
      reported(at(10), 'almost'),
    ], NOW)
    expect(notes).toEqual({ ignoredUnknown: 0, duplicateOrLate: 0, conflictingId: 0 })
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      taskID: 't1', title: 'Better title', summaries: ['kickoff', 'halfway', 'almost'], startedAt: at(9), lastAt: at(10), status: 'Doing',
      sessionIDs: ['s-1'], tool: 'claude', project: { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' },
    })
    expect(tasks[0]!.archivedAt).toBeUndefined()
    expect(tasks[0]!.points).toEqual([at(9), at(9, 30), at(10)])
  })

  it('a report or archive for an unknown task id is ignored and noted', () => {
    const { tasks, notes } = foldReports([reported(at(9), 'orphan', { taskID: 'ghost' }), archived(at(9, 5), { taskID: 'ghost' })], NOW)
    expect(tasks).toEqual([])
    expect(notes.ignoredUnknown).toBe(2)
  })

  it('exactly 24h open is Done', () => {
    const { tasks } = foldReports([started(NOW - REPORTED_OPEN_MS)], NOW)
    expect(tasks[0]!.status).toBe('Done')
  })

  it('23h59m open is Doing', () => {
    const { tasks } = foldReports([started(NOW - REPORTED_OPEN_MS + MIN)], NOW)
    expect(tasks[0]!.status).toBe('Doing')
  })

  it('the 24h rule counts from the last report, not from the start', () => {
    const day = REPORTED_OPEN_MS
    const open = (lastReportAgo: number) => foldReports([started(NOW - 3 * day), reported(NOW - lastReportAgo, 'still going')], NOW).tasks[0]!.status
    expect(open(MIN)).toBe('Doing')
    expect(open(day - MIN)).toBe('Doing')
    expect(open(day)).toBe('Done')
    expect(open(day + MIN)).toBe('Done')
  })

  it('a task with no report is Done 24h after its start', () => {
    expect(foldReports([started(NOW - REPORTED_OPEN_MS - MIN)], NOW).tasks[0]!.status).toBe('Done')
  })

  it('an event id seen twice is applied once and the repeat is counted', () => {
    const dup = reported(at(9, 30), 'once', { id: 'same-id' })
    const { tasks, notes } = foldReports([started(at(9), { id: 's1' }), dup, { ...dup }, { ...dup, kind: 'task.archived' }], NOW)
    expect(tasks[0]!.summaries).toEqual(['once'])
    expect(tasks[0]!.archivedAt).toBeUndefined()
    // The identical repeat is a duplicate; the same id on a different kind is a conflict (M2), not a silent duplicate.
    expect(notes.duplicateOrLate).toBe(1)
    expect(notes.conflictingId).toBe(1)
  })

  it('an id reused for a different task is counted as a conflicting id, not as a duplicate', () => {
    const first = reported(at(9, 30), 'first', { id: 'k' })
    const other = reported(at(9, 40), 'other task', { id: 'k', taskID: 't2' })
    const { tasks, notes } = foldReports([started(at(9)), started(at(9, 5), { taskID: 't2' }), first, other], NOW)
    expect(tasks.find((t) => t.taskID === 't2')!.summaries).toEqual([])
    expect(notes).toEqual({ ignoredUnknown: 0, duplicateOrLate: 0, conflictingId: 1 })
  })

  it('archived is Done', () => {
    const { tasks } = foldReports([started(at(11)), archived(at(11, 5), { summary: 'wrapped up' })], NOW)
    expect(tasks[0]).toMatchObject({ status: 'Done', archivedAt: at(11, 5), summaries: ['wrapped up'] })
  })

  it('duplicate archive folds to one, first wins', () => {
    const { tasks, notes } = foldReports([started(at(9)), archived(at(10)), archived(at(11), { summary: 'second' })], NOW)
    expect(tasks[0]!.archivedAt).toBe(at(10))
    expect(tasks[0]!.summaries).toEqual([])
    expect(notes.duplicateOrLate).toBe(1)
  })

  it('report after archive ignored and noted', () => {
    const { tasks, notes } = foldReports([started(at(9)), archived(at(10)), reported(at(11), 'too late')], NOW)
    expect(tasks[0]!.summaries).toEqual([])
    expect(tasks[0]!.lastAt).toBe(at(10))
    expect(notes.duplicateOrLate).toBe(1)
  })

  it('a second start for the same id is ignored and noted', () => {
    const { tasks, notes } = foldReports([started(at(9)), started(at(10), { taskTitle: 'Other' })], NOW)
    expect(tasks[0]).toMatchObject({ title: 'Plan', startedAt: at(9) })
    expect(notes.duplicateOrLate).toBe(1)
  })

  it('keeps tasks apart and in first-seen order', () => {
    const { tasks } = foldReports([started(at(9), { taskID: 'a' }), started(at(8), { taskID: 'b' })], NOW)
    expect(tasks.map((t) => t.taskID)).toEqual(['a', 'b'])
  })
})

describe('mergeTasks', () => {
  it('report overrides overlapping derived title', () => {
    const { tasks } = mergeTasks([session('s1', A, [at(9, 10), at(9, 40)])], [task()], DAY, NOW)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      id: 'report:t1', kind: 'reported', title: 'Reported title', titleKind: 'report', summary: 'did it', summaries: ['did it'],
      sources: ['report', 'claude'], attributed: ['claude:s1'], status: 'Doing',
    })
    expect(tasks[0]!.project).toEqual(A)
  })

  it('sessionID match beats larger overlap in same project', () => {
    const mine = session('mine', A, [at(9, 50), at(9, 55)])
    // `wide` overlaps the session far more than `named` does, but `named` names the session id.
    const wide = task({ taskID: 'wide', startedAt: at(9), lastAt: at(11), points: [at(9)] })
    const named = task({ taskID: 'named', startedAt: at(9, 54), lastAt: at(9, 56), points: [at(9, 54)], sessionIDs: ['mine'] })
    const { tasks } = mergeTasks([mine], [wide, named], DAY, NOW)
    expect(tasks.find((t) => t.id === 'report:named')!.attributed).toEqual(['claude:mine'])
    expect(tasks.find((t) => t.id === 'report:wide')!.attributed).toEqual([])
  })

  it('sessionID match across projects never claims', () => {
    const other = session('x', B, [at(9, 10)])
    const { tasks } = mergeTasks([other], [task({ sessionIDs: ['x'] })], DAY, NOW)
    expect(tasks.find((t) => t.kind === 'reported')!.attributed).toEqual([])
    expect(tasks.find((t) => t.id === 'claude:x')).toMatchObject({ kind: 'derived', title: 'derived x', project: B })
  })

  it('non-overlapping passive stays derived', () => {
    const { tasks } = mergeTasks([session('s1', A, [at(15), at(15, 30)])], [task()], DAY, at(16))
    expect(tasks.find((t) => t.id === 'claude:s1')).toMatchObject({ kind: 'derived', title: 'derived s1', titleKind: 'ai-title' })
  })

  it('a session starting within 5 minutes before the task start is claimed', () => {
    const { tasks } = mergeTasks([session('s1', A, [at(8, 56), at(8, 58)])], [task()], DAY, NOW)
    expect(tasks.find((t) => t.kind === 'reported')!.attributed).toEqual(['claude:s1'])
  })

  it('largest overlap wins between two reported tasks', () => {
    const s = session('s1', A, [at(9), at(10)])
    const small = task({ taskID: 'small', startedAt: at(9, 50), lastAt: at(10, 5), points: [at(9, 50)] })
    const large = task({ taskID: 'large', startedAt: at(9), lastAt: at(9, 45), points: [at(9)] })
    const { tasks } = mergeTasks([s], [small, large], DAY, NOW)
    expect(tasks.find((t) => t.id === 'report:large')!.attributed).toEqual(['claude:s1'])
    expect(tasks.find((t) => t.id === 'report:small')!.attributed).toEqual([])
  })

  it('tie goes to later report', () => {
    const s = session('s1', A, [at(9), at(10)])
    // Both windows (start - 5 min .. 10:30) cover the whole session, so the overlap is equal.
    const early = task({ taskID: 'early', startedAt: at(9, 0), lastAt: at(10, 30), points: [at(9)] })
    const late = task({ taskID: 'late', startedAt: at(9, 1), lastAt: at(10, 30), points: [at(9, 1)] })
    const { tasks } = mergeTasks([s], [early, late], DAY, NOW)
    expect(tasks.filter((t) => (t.attributed ?? []).length > 0).map((t) => t.id)).toEqual(['report:late'])
  })

  it('the archived end bounds the claim window', () => {
    const afterArchive = session('s1', A, [at(11), at(11, 20)])
    const t = task({ startedAt: at(9), lastAt: at(10), archivedAt: at(10), status: 'Done' })
    const { tasks } = mergeTasks([afterArchive], [t], DAY, NOW)
    expect(tasks.find((x) => x.id === 'claude:s1')).toMatchObject({ kind: 'derived' })
  })

  it('report points count as activity', () => {
    const { pointsByProject } = mergeTasks([], [task({ points: [at(10), at(9, 15), at(9, 15)] })], DAY, NOW)
    expect(pointsByProject.get(A.key)).toEqual([at(9, 15), at(10)])
  })

  it('claimed session points still count toward activeMs', () => {
    const { pointsByProject } = mergeTasks([session('s1', A, [at(9, 10), at(9, 40)])], [task({ points: [at(9, 25)] })], DAY, NOW)
    expect(pointsByProject.get(A.key)).toEqual([at(9, 10), at(9, 25), at(9, 40)])
  })

  it('only in-day points are counted, and a task with none in the day is not shown', () => {
    const yesterday = task({ startedAt: at(9, 0, 0), lastAt: at(10, 0, 0), points: [at(9, 0, 0)] })
    const { tasks, pointsByProject } = mergeTasks([], [yesterday], DAY, NOW)
    expect(tasks).toEqual([])
    expect(pointsByProject.size).toBe(0)
  })

  it('a reported task with only an attributed session gets firstTs/lastTs from the union of in-day points', () => {
    const { tasks } = mergeTasks([session('s1', A, [at(9, 5), at(9, 50)])], [task({ points: [at(9, 20)] })], DAY, NOW)
    expect(tasks[0]).toMatchObject({ firstTs: at(9, 5), lastTs: at(9, 50) })
  })

  it('derived task status uses the 10 minute live rule', () => {
    const live = mergeTasks([session('s1', A, [at(11, 55)])], [], DAY, NOW).tasks[0]!
    const stale = mergeTasks([session('s1', A, [at(11, 55)])], [], DAY, NOW + DERIVED_LIVE_MS).tasks[0]!
    expect([live.status, stale.status]).toEqual(['Doing', 'Done'])
  })

  it('PP-8 each passive session appears once and a claimed session shows its report title', () => {
    let seed = 7
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
    for (let run = 0; run < 200; run++) {
      const projects = [A, B]
      const sessions: SourceSession[] = Array.from({ length: 1 + rnd(6) }, (_, i) => {
        const start = at(8) + rnd(300) * MIN
        return session(`s${i}`, projects[rnd(2)]!, [start, start + rnd(60) * MIN].sort((a, b) => a - b), i % 2 === 0 ? { source: 'cursor' } : {})
      })
      const reports: ReportedTask[] = Array.from({ length: rnd(4) }, (_, i) => {
        const startedAt = at(8) + rnd(300) * MIN
        return task({
          taskID: `r${i}`, title: `Title r${i}`, project: projects[rnd(2)]!, startedAt, lastAt: startedAt + rnd(120) * MIN, points: [startedAt],
          sessionIDs: rnd(3) === 0 ? [`s${rnd(6)}`] : [],
        })
      })
      const { tasks } = mergeTasks(sessions, reports, DAY, NOW)
      const shown = tasks.flatMap((t) => (t.kind === 'derived' ? [t.id] : t.attributed ?? []))
      const expected = sessions.map((s) => `${s.source}:${s.sessionId}`)
      expect([...shown].sort(), `run ${run} (seed in loop)`).toEqual([...expected].sort())
      for (const t of tasks.filter((x) => x.kind === 'reported')) expect(t.title).toBe(reports.find((r) => `report:${r.taskID}` === t.id)!.title)
    }
  })
})
