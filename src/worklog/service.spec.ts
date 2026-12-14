import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService } from './service.js'
import { fixtureDeps, fixtureProbe, FIXTURE_CLAUDE_DIR } from '../__fixtures__/worklog/fixture-deps.js'

const MIN = 60_000
const DATE = '2026-09-30'
let prevTz: string | undefined
const made: string[] = []

beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function tmpClaudeWithTmpProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-svc-claude-'))
  made.push(dir)
  const proj = join(dir, 'projects', '-private-tmp-claude-502-x')
  mkdirSync(proj, { recursive: true })
  writeFileSync(join(proj, 't.jsonl'), JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: '/private/tmp/claude-502/x', sessionId: 't', message: { role: 'user', content: 'tmp work' } }) + '\n')
  return dir
}

describe('worklog service day()', () => {
  it('2026-09-30: proj-a 55 min, proj-b 15 min, total 70 min', async () => {
    const day = await createWorklogService(fixtureDeps()).day(DATE, [])
    expect(day.date).toBe(DATE)
    expect(day.timeZone).toBe('Europe/Madrid')
    expect(day.activeMs).toBe(70 * MIN)
    expect(day.projects.map((p) => [p.project.key, p.activeMs])).toEqual([
      ['/fx/proj-a', 55 * MIN],
      ['/fx/proj-b', 15 * MIN],
    ])
    const a = day.projects[0]!
    expect(a.sessions).toEqual([
      { projectKey: '/fx/proj-a', start: new Date(2026, 8, 30, 8, 55).getTime(), end: new Date(2026, 8, 30, 9, 50).getTime(), points: 4 },
    ])
    // A finished day with no recap CLI configured (fixtureDeps): unavailable, with the reason the UI tooltips.
    expect(a.recap).toEqual({ status: 'unavailable', reason: 'no claude or cursor-agent on PATH (or recaps are off)' })
    expect(a.tasks).toHaveLength(1)
    expect(a.tasks[0]).toMatchObject({
      id: 'claude:s1', kind: 'derived', title: 'Fix login', titleKind: 'ai-title', status: 'Done', sources: ['claude'],
      firstTs: new Date(2026, 8, 30, 9, 0).getTime(), lastTs: new Date(2026, 8, 30, 9, 50).getTime(),
      project: { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' },
    })
    expect(day.projects[1]!.tasks[0]).toMatchObject({ id: 'claude:s2', title: 'Fix the login bug', titleKind: 'first-prompt' })
    expect(day.hiddenCount).toBe(0)
    expect(day.dayEnd - day.dayStart).toBe(24 * 60 * MIN)
  })

  it('hidden proj-b excluded and counted', async () => {
    const day = await createWorklogService(fixtureDeps()).day(DATE, ['/fx/proj-b'])
    expect(day.projects.map((p) => p.project.key)).toEqual(['/fx/proj-a'])
    expect(day.activeMs).toBe(55 * MIN)
    expect(day.hiddenCount).toBe(1)
  })

  it('excluded tmp project counted in diagnostics', async () => {
    const claudeDir = tmpClaudeWithTmpProject()
    const day = await createWorklogService(fixtureDeps({ claudeDir, tmpDirs: ['/tmp', '/private/tmp'] })).day(DATE, [])
    expect(day.projects).toEqual([])
    expect(day.diagnostics.excludedProjects).toBe(1)
  })

  it('tmpDirs: [] keeps a real temp-dir project', async () => {
    const claudeDir = tmpClaudeWithTmpProject()
    const day = await createWorklogService(fixtureDeps({ claudeDir, tmpDirs: [] })).day(DATE, [])
    expect(day.projects.map((p) => p.project.key)).toEqual(['/private/tmp/claude-502/x'])
    expect(day.diagnostics.excludedProjects).toBe(0)
  })

  it('PP-4 day total = sum of projects', async () => {
    const day = await createWorklogService(fixtureDeps()).day(DATE, [])
    expect(day.activeMs).toBe(day.projects.reduce((a, p) => a + p.activeMs, 0))
  })

  it('derived task Doing within 10 min of lastTs', async () => {
    const lastTs = new Date(2026, 8, 30, 14, 10).getTime()
    const doing = await createWorklogService(fixtureDeps({ now: () => lastTs + 10 * MIN })).day(DATE, [])
    const done = await createWorklogService(fixtureDeps({ now: () => lastTs + 11 * MIN })).day(DATE, [])
    expect(doing.projects.find((p) => p.project.key === '/fx/proj-b')!.tasks[0]!.status).toBe('Doing')
    expect(done.projects.find((p) => p.project.key === '/fx/proj-b')!.tasks[0]!.status).toBe('Done')
  })

  it('a day with no activity yields an empty payload with the Claude source reported found', async () => {
    const day = await createWorklogService(fixtureDeps()).day('2026-09-29', [])
    expect(day.projects).toEqual([])
    expect(day.activeMs).toBe(0)
    expect(day.diagnostics.sources.claude).toMatchObject({ found: true })
  })

  it('missing Claude dir reports claude found:false with a reason', async () => {
    const svc = createWorklogService(fixtureDeps({ claudeDir: join(tmpdir(), 'tt-no-such-claude-dir') }))
    const day = await svc.day(DATE, [])
    expect(day.diagnostics.sources.claude.found).toBe(false)
    expect(day.diagnostics.sources.claude.reason).toMatch(/not found/i)
    const st = await svc.status()
    expect(st.sources.claude.found).toBe(false)
  })

  it('status() carries the change stamp, per-source availability, indexing and the report log path', async () => {
    const deps = fixtureDeps()
    const svc = createWorklogService(deps)
    await svc.status()
    await svc.settled()
    const st = await svc.status()
    expect(st.sources.claude.found).toBe(true)
    expect(st.sources.cursor.found).toBe(false)
    expect(st.sources.cursor.reason).toMatch(/not found/i)
    expect(st.sources.report).toEqual({ found: false, reason: expect.stringMatching(/no report log/i) })
    expect(st.indexing).toEqual({ done: true, percent: 100 })
    expect(st.stamp).toMatch(/^\d+:0:0:\d+@[\d.]+:true:0:0:0:100:0:[0-9a-z]+:\d+$/)
    expect(st.reportLog).toEqual({ path: deps.reportLogFile, exists: false })
  })

  it('no source reports the old not-read placeholder', async () => {
    const day = await createWorklogService(fixtureDeps()).day(DATE, [])
    for (const src of Object.values(day.diagnostics.sources)) expect(src.reason ?? '').not.toMatch(/not read in this build/i)
  })
})

describe('worklog service robustness (REM-FIX 2)', () => {
  function poisonedClaudeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'tt-svc-poison-'))
    made.push(dir)
    cpSync(FIXTURE_CLAUDE_DIR, dir, { recursive: true })
    const proj = join(dir, 'projects', '-fx-poison')
    mkdirSync(proj, { recursive: true })
    const ev = (cwd: string) => JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd, sessionId: 'p1', message: { role: 'user', content: 'poison' } })
    writeFileSync(join(proj, 'p1.jsonl'), `${ev('/fx/poison/loop')}\n${ev('/fx/poison/nul\u0000x')}\n`)
    return dir
  }
  const throwingProbe = {
    stat: (p: string) => {
      if (p.startsWith('/fx/poison')) throw Object.assign(new Error('too many links'), { code: 'ELOOP' })
      return fixtureProbe.stat(p)
    },
    readFile: () => null,
  }

  it('a path whose probe throws does not fail the day: other projects keep exact activeMs and the problem is counted', async () => {
    const svc = createWorklogService(fixtureDeps({ claudeDir: poisonedClaudeDir(), probe: throwingProbe }))
    const day = await svc.day(DATE, [])
    expect(day.projects.map((p) => p.project.key).sort()).toEqual(['/fx/poison/loop', '/fx/proj-a', '/fx/proj-b'])
    expect(day.projects.find((p) => p.project.key === '/fx/proj-a')!.activeMs).toBe(55 * MIN)
    expect(day.projects.find((p) => p.project.key === '/fx/proj-b')!.activeMs).toBe(15 * MIN)
    const notes = day.diagnostics.sources.claude.notes ?? []
    expect(notes).toContain('1 path(s) could not be resolved')
    expect(notes.some((n) => n.includes('malformed'))).toBe(true)
  })

  it('malformed and long-line counters reach diagnostics notes', async () => {
    const day = await createWorklogService(fixtureDeps()).day(DATE, [])
    expect(day.diagnostics.sources.claude.notes).toEqual(['1 malformed or truncated transcript line(s) skipped'])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('mode-000 projects dir: day and status agree on permission denied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-svc-locked-'))
    made.push(dir)
    mkdirSync(join(dir, 'projects'))
    chmodSync(join(dir, 'projects'), 0o000)
    try {
      const svc = createWorklogService(fixtureDeps({ claudeDir: dir }))
      const day = await svc.day(DATE, [])
      const st = await svc.status()
      for (const c of [day.diagnostics.sources.claude, st.sources.claude]) {
        expect(c.found).toBe(false)
        expect(c.reason).toBe(`permission denied reading ${join(dir, 'projects')}`)
      }
    } finally {
      chmodSync(join(dir, 'projects'), 0o755)
    }
  })

  it('today() follows the injected clock', () => {
    const svc = createWorklogService(fixtureDeps({ now: () => new Date(2026, 5, 15, 23, 30).getTime() }))
    expect(svc.today()).toBe('2026-06-15')
  })
})

describe('worklog service: broken dirs and day-scoped diagnostics (REM-FIX 3)', () => {
  it('a symlink-loop projects dir reports claude found:false with a surfaced reason in day and status, not a thrown error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-svc-loop-'))
    made.push(dir)
    symlinkSync('projects', join(dir, 'projects'))
    const svc = createWorklogService(fixtureDeps({ claudeDir: dir }))
    const day = await svc.day(DATE, [])
    expect(day.projects).toEqual([])
    expect(day.diagnostics.sources.claude.found).toBe(false)
    expect(day.diagnostics.sources.claude.reason).toBe(`Claude projects directory cannot be read (symlink loop or invalid path): ${join(dir, 'projects')}`)
    const st = await svc.status()
    expect(st.sources.claude).toEqual(day.diagnostics.sources.claude)
  })

  it('an excluded project active only on a later day is not counted for the requested day', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-svc-scope-'))
    made.push(dir)
    cpSync(FIXTURE_CLAUDE_DIR, dir, { recursive: true })
    const proj = join(dir, 'projects', '-private-tmp-claude-502-later')
    mkdirSync(proj, { recursive: true })
    const ev = (ts: string) => JSON.stringify({ type: 'user', timestamp: ts, cwd: '/private/tmp/claude-502/later', sessionId: 'later', message: { role: 'user', content: 'later' } })
    writeFileSync(join(proj, 'later.jsonl'), ev('2026-10-01T10:00:00+02:00') + '\n{"broken":\n')
    const deps = { claudeDir: dir, tmpDirs: ['/tmp', '/private/tmp'] }
    const sep30 = await createWorklogService(fixtureDeps(deps)).day('2026-09-30', [])
    expect(sep30.diagnostics.excludedProjects).toBe(0)
    // The fixture's own s2.jsonl has one malformed line; the later file's broken line must not add a second.
    expect(sep30.diagnostics.sources.claude.notes).toEqual(['1 malformed or truncated transcript line(s) skipped'])
    expect(sep30.activeMs).toBe(70 * MIN)
    const oct1 = await createWorklogService(fixtureDeps(deps)).day('2026-10-01', [])
    expect(oct1.diagnostics.excludedProjects).toBe(1)
  })

  it('a symlink-loop entry inside a project dir does not fail the day and is surfaced in the Data notes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-svc-entry-loop-'))
    made.push(dir)
    cpSync(FIXTURE_CLAUDE_DIR, dir, { recursive: true })
    symlinkSync('-loop', join(dir, 'projects', '-loop'))
    const day = await createWorklogService(fixtureDeps({ claudeDir: dir })).day(DATE, [])
    expect(day.activeMs).toBe(70 * MIN)
    expect(day.diagnostics.sources.claude.notes).toContain('1 entry could not be read (symlink loop or invalid path)')
  })

  it('pluralises the unreadable-entries note (1 entry, 2 entries)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-svc-entry-loops-'))
    made.push(dir)
    cpSync(FIXTURE_CLAUDE_DIR, dir, { recursive: true })
    symlinkSync('-loop', join(dir, 'projects', '-loop'))
    symlinkSync('-loop2', join(dir, 'projects', '-loop2'))
    const day = await createWorklogService(fixtureDeps({ claudeDir: dir })).day(DATE, [])
    expect(day.diagnostics.sources.claude.notes).toContain('2 entries could not be read (symlink loop or invalid path)')
    expect(day.diagnostics.sources.claude.notes?.join(' ')).not.toMatch(/\b1 entries\b|\b2 entry\b/)
  })
})
