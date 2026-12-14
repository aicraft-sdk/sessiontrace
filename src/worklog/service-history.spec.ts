import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService, type WorklogService } from './service.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import { at, newClaudeDir, writeTranscript } from '../__fixtures__/worklog/claude-gen.js'
import { buildStateDb, buildTrackingDb } from '../__fixtures__/worklog/cursor-db.js'
import { isSqliteAvailable } from '../sqlite.js'

// Week / Insights / projectKeys on top of the same per-day results as day().
// "Today" is the fixture clock: 2026-10-01 10:00 local (Europe/Madrid).
const MIN = 60_000
const made: string[] = []
const services: WorklogService[] = []
let prevTz: string | undefined
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  for (const s of services) s.close()
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

function make(deps: Parameters<typeof fixtureDeps>[0] = {}, opts: Parameters<typeof createWorklogService>[1] = { background: false }): WorklogService {
  const s = createWorklogService(fixtureDeps(deps), opts)
  services.push(s)
  return s
}

describe('week()', () => {
  it('normalizes any date to its Monday and always has 7 days', async () => {
    for (const d of ['2026-09-28', '2026-09-30', '2026-10-04']) {
      const w = await make().week(d, [])
      expect(w.start).toBe('2026-09-28')
      expect(w.end).toBe('2026-10-04')
      expect(w.days.map((x) => x.date)).toEqual(['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'])
    }
  })

  it('a week day has the same activeMs as day() and adds the wall-clock number', async () => {
    const svc = make()
    const w = await svc.week('2026-09-28', [])
    const day = await svc.day('2026-09-30', [])
    const wed = w.days[2]!
    expect(wed.activeMs).toBe(day.activeMs)
    expect(wed.activeMs).toBe(70 * MIN)
    expect(wed.wallActiveMs).toBe(day.wallActiveMs)
    expect(wed.sessions.map((s) => [s.projectKey, (s.end - s.start) / MIN])).toEqual([['/fx/proj-a', 55], ['/fx/proj-b', 15]])
    expect(w.activeMs).toBe(70 * MIN)
    expect(w.totals.map((t) => [t.project.key, t.activeMs / MIN])).toEqual([['/fx/proj-a', 55], ['/fx/proj-b', 15]])
    expect(w.totals.reduce((a, t) => a + t.share, 0)).toBeCloseTo(1, 9)
    expect(w.shipped.map((t) => t.id).sort()).toEqual(['claude:s1', 'claude:s2'])
    expect(w.partial).toBe(false)
  })

  it('a hidden project leaves the week totals and is counted once', async () => {
    const w = await make().week('2026-09-28', ['/fx/proj-b'])
    expect(w.totals.map((t) => t.project.key)).toEqual(['/fx/proj-a'])
    expect(w.activeMs).toBe(55 * MIN)
    expect(w.hiddenCount).toBe(1)
    expect(w.shipped.map((t) => t.id)).toEqual(['claude:s1'])
  })

  it('the DST fall-back week (Europe/Madrid, 2026-10-19..25): local-day bounds, 25 h Sunday, lead clipped at local midnight', async () => {
    const dir = newClaudeDir(made)
    // Monday 00:02 local: lead clipped at the day start -> 2 min. Tuesday 09:00 -> 5 min.
    writeTranscript(dir, '/gen/a', 'a1', [at('2026-10-19', 0, 2), at('2026-10-20', 9, 0)])
    // Sunday 02:30 CEST (00:30Z) and the repeated 02:30 CET (01:30Z): 60 real minutes apart -> two 5-minute sessions.
    writeTranscript(dir, '/gen/a', 'a2', [Date.UTC(2026, 9, 25, 0, 30), Date.UTC(2026, 9, 25, 1, 30)])
    // Next Monday belongs to the next week.
    writeTranscript(dir, '/gen/a', 'a3', [at('2026-10-26', 9, 0)])
    const w = await make({ claudeDir: dir }).week('2026-10-22', [])
    expect(w.start).toBe('2026-10-19')
    expect(w.days.map((d) => d.activeMs / MIN)).toEqual([2, 5, 0, 0, 0, 0, 10])
    expect(w.activeMs).toBe(17 * MIN)
    expect(w.wallActiveMs).toBe(17 * MIN)
    const sunday = w.days[6]!
    expect(sunday.sessions).toHaveLength(2)
    const next = await make({ claudeDir: dir }).week('2026-10-26', [])
    expect(next.days.map((d) => d.activeMs / MIN)).toEqual([5, 0, 0, 0, 0, 0, 0])
  })

  it('the DST spring-forward week (2026-03-23..29): the 23 h Sunday counts real minutes', async () => {
    const dir = newClaudeDir(made)
    // 01:30 CET (00:30Z) and 03:10 CEST (01:10Z): 40 real minutes apart -> one session 00:25Z-01:10Z = 45 min.
    writeTranscript(dir, '/gen/a', 'a1', [Date.UTC(2026, 2, 29, 0, 30), Date.UTC(2026, 2, 29, 1, 10)])
    const w = await make({ claudeDir: dir }).week('2026-03-25', [])
    expect(w.days.map((d) => d.activeMs / MIN)).toEqual([0, 0, 0, 0, 0, 0, 45])
  })

  it('wall-clock and per-project sums differ when projects overlap, per day and for the week', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/gen/a', 'a1', [at('2026-09-30', 9, 0), at('2026-09-30', 9, 10)])
    writeTranscript(dir, '/gen/b', 'b1', [at('2026-09-30', 9, 5), at('2026-09-30', 9, 30)])
    const w = await make({ claudeDir: dir }).week('2026-09-28', [])
    expect(w.days[2]).toMatchObject({ activeMs: 45 * MIN, wallActiveMs: 35 * MIN })
    expect(w.activeMs).toBe(45 * MIN)
    expect(w.wallActiveMs).toBe(35 * MIN)
  })

  it('notes are scoped to the week and counted once: a file spanning two days with one bad line counts once, an excluded project once', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/gen/a', 'a1', [at('2026-09-29', 9, 0), at('2026-09-30', 9, 0)], { malformed: 1 })
    writeTranscript(dir, '/private/tmp/claude-502/x', 'x1', [at('2026-09-29', 11, 0), at('2026-09-30', 11, 0)])
    writeTranscript(dir, '/gen/old', 'o1', [at('2026-09-15', 9, 0)], { malformed: 3 })
    const svc = make({ claudeDir: dir, tmpDirs: ['/tmp', '/private/tmp'] })
    const w = await svc.week('2026-09-28', [])
    expect(w.diagnostics.sources.claude.notes).toEqual(['1 malformed or truncated transcript line(s) skipped'])
    expect(w.diagnostics.excludedProjects).toBe(1)
    expect((await svc.day('2026-09-29', [])).diagnostics.sources.claude.notes).toEqual(['1 malformed or truncated transcript line(s) skipped'])
  })
})

describe('cold history never blocks a week or insights request past the budget', () => {
  it('week and insights spend the inline budget, say partial, and a refetch after the fill is complete', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => { release = r })
    const { readClaudeFile } = await import('./sources/claude.js')
    const gated = async (file: string) => {
      await gate
      return readClaudeFile(file)
    }
    const svc = make({}, { inlineBudgetMs: 0, background: false, readClaude: gated })
    const w = await svc.week('2026-09-28', [])
    expect(w.partial).toBe(true)
    expect(w.activeMs).toBe(0)
    const ins = await svc.insights('30', undefined, [])
    expect(ins.partial).toBe(true)
    expect(ins.totalActiveMs).toBe(0)
    release()
    await svc.settled()
    const done = await svc.week('2026-09-28', [])
    expect(done.partial).toBe(false)
    expect(done.activeMs).toBe(70 * MIN)
    expect((await svc.insights('30', undefined, [])).totalActiveMs).toBe(70 * MIN)
  })

  it('a slow transcript read holds a week request for at most the budget, not for the sum of the reads', async () => {
    const { readClaudeFile } = await import('./sources/claude.js')
    const slow = async (file: string) => {
      await new Promise((r) => setTimeout(r, 400))
      return readClaudeFile(file)
    }
    const svc = make({}, { inlineBudgetMs: 50, background: false, readClaude: slow })
    const t0 = Date.now()
    const w = await svc.week('2026-09-28', [])
    expect(Date.now() - t0).toBeLessThan(900) // three 400 ms reads in sequence would take >= 1200 ms
    expect(w.partial).toBe(true)
    await svc.settled()
  })
})

describe('insights()', () => {
  async function history() {
    const dir = newClaudeDir(made)
    // One single-point (5 min) day each; today is 2026-10-01.
    for (const [i, d] of ['2026-10-01', '2026-09-25', '2026-09-10', '2026-07-15', '2026-03-01'].entries()) writeTranscript(dir, '/gen/a', `a${i}`, [at(d, 9, 0)])
    writeTranscript(dir, '/gen/b', 'b0', [at('2026-09-25', 14, 0)])
    return make({ claudeDir: dir })
  }

  it('7 / 30 / 90 / all are rolling day ranges ending today; all starts at the earliest indexed day', async () => {
    const svc = await history()
    const total = async (r: '7' | '30' | '90' | 'all') => (await svc.insights(r, undefined, [])).totalActiveMs / MIN
    expect(await total('7')).toBe(15) // 10-01 (a) and 09-25 (a + b: 5 + 5)
    expect(await total('30')).toBe(20) // + 09-10
    expect(await total('90')).toBe(25) // + 07-15
    const all = await svc.insights('all', undefined, [])
    expect(all.totalActiveMs / MIN).toBe(30)
    expect(all.from).toBe('2026-03-01')
    expect(all.to).toBe('2026-10-01')
    const seven = await svc.insights('7', undefined, [])
    expect(seven.from).toBe('2026-09-25')
    expect(seven.to).toBe('2026-10-01')
  })

  it('heatmap has 182 entries ending today whatever the range, with shares summing to 1', async () => {
    const svc = await history()
    for (const r of ['7', '30', '90', 'all'] as const) {
      const ins = await svc.insights(r, undefined, [])
      expect(ins.heatmap, r).toHaveLength(182)
      expect(ins.heatmap[181]!.date).toBe('2026-10-01')
      expect(ins.heatmap[0]!.date).toBe('2026-04-03')
      expect(ins.byProject.reduce((a, p) => a + p.share, 0)).toBeCloseTo(1, 9)
    }
    const ins = await svc.insights('30', undefined, [])
    expect(ins.heatmap.find((h) => h.date === '2026-09-25')).toEqual({ date: '2026-09-25', activeMs: 10 * MIN, wallActiveMs: 10 * MIN })
    expect(ins.byProject.map((p) => [p.project.key, p.activeMs / MIN, p.activeDays])).toEqual([['/gen/a', 15, 3], ['/gen/b', 5, 1]])
  })

  it('an empty history gives no projects, a full empty heatmap and no NaN', async () => {
    const ins = await make({ claudeDir: newClaudeDir(made) }).insights('30', undefined, [])
    expect(ins.byProject).toEqual([])
    expect(ins.heatmap).toHaveLength(182)
    expect(JSON.stringify(ins)).not.toMatch(/NaN/)
  })

  it('project detail filters the tasks and covers the range', async () => {
    const svc = await history()
    const ins = await svc.insights('30', '/gen/b', [])
    expect(ins.project?.project.key).toBe('/gen/b')
    expect(ins.project?.activeMs).toBe(5 * MIN)
    expect(ins.project?.daily).toHaveLength(30)
    expect(ins.project?.tasks.map((t) => t.id)).toEqual(['claude:b0'])
    expect((await svc.insights('30', '/gen/zzz', [])).project).toBeUndefined()
  })

  it('hidden projects leave insights', async () => {
    const svc = await history()
    const ins = await svc.insights('30', undefined, ['/gen/a'])
    expect(ins.byProject.map((p) => p.project.key)).toEqual(['/gen/b'])
    expect(ins.hiddenCount).toBe(1)
  })
})

describe('projectKeys()', () => {
  it.skipIf(!isSqliteAvailable())('lists Cursor projects too and never the no-workspace pseudo-project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-wl-pk-'))
    made.push(dir)
    const iso = (h: number) => new Date(at('2026-09-30', h, 0)).toISOString()
    const stateDb = join(dir, 'state.vscdb')
    buildStateDb(stateDb, [
      { id: 'c1', createdAt: at('2026-09-30', 11, 0), lastUpdatedAt: at('2026-09-30', 11, 5), name: 'a', fsPath: '/gen/cursor-only', bubbles: [iso(11)] },
      { id: 'c2', createdAt: at('2026-09-30', 12, 0), lastUpdatedAt: at('2026-09-30', 12, 5), name: 'b', bubbles: [iso(12)] },
    ])
    const trackingDb = join(dir, 'ai-tracking', 'ai-code-tracking.db')
    buildTrackingDb(trackingDb, [])
    const svc = make({ claudeDir: newClaudeDir(made), cursorStateDb: stateDb, cursorTrackingDb: trackingDb, cursorBaseDir: dir })
    expect(await svc.projectKeys(90)).toEqual(['/gen/cursor-only'])
    const w = await svc.week('2026-09-28', [], { includeUnattributed: true })
    expect(w.totals.map((t) => t.project.key).sort()).toEqual(['/gen/cursor-only', 'cursor:no-workspace'])
  })


  it('projectKeys(90) lists the fixture roots, sorted', async () => {
    expect(await make().projectKeys(90)).toEqual(['/fx/proj-a', '/fx/proj-b'])
  })

  it('projectKeys ignores hidden state and the window: older activity is left out', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/gen/recent', 'r1', [at('2026-09-20', 9, 0)])
    writeTranscript(dir, '/gen/ancient', 'n1', [at('2026-03-01', 9, 0)])
    const svc = make({ claudeDir: dir })
    expect(await svc.projectKeys(90)).toEqual(['/gen/recent'])
    expect(await svc.projectKeys(300)).toEqual(['/gen/ancient', '/gen/recent'])
    expect(await svc.projectKeys(5)).toEqual([])
  })

  it('excluded paths never appear', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/private/tmp/claude-502/x', 'x1', [at('2026-09-30', 9, 0)])
    writeTranscript(dir, '/gen/a', 'a1', [at('2026-09-30', 9, 0)])
    expect(await make({ claudeDir: dir, tmpDirs: ['/private/tmp'] }).projectKeys(30)).toEqual(['/gen/a'])
  })
})
