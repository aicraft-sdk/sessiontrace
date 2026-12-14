import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, utimesSync, symlinkSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import {
  listClaudeFiles, readClaudeFile, toSourceSessions, readClaudeSessions, createClaudeCache, claudeProjectsStatus,
  type ClaudeFileRef,
} from './claude.js'

const FIXTURE_PROJECTS = resolvePath(__dirname, '../../__fixtures__/worklog/claude/projects')
const MIN = 60_000
const at = (h: number, m: number) => new Date(2026, 8, 30, h, m).getTime()

const resolveRoot = (path: string) => {
  const root = path.startsWith('/fx/proj-a') ? '/fx/proj-a' : path.startsWith('/fx/proj-b') ? '/fx/proj-b' : path
  return { key: root, name: root.split('/').pop() ?? root, path: root }
}
const notExcluded = () => false

let prevTz: string | undefined
let tmp: string
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
  tmp = mkdtempSync(join(tmpdir(), 'tt-claude-src-'))
  // The fixture checkout has no stable mtime: pin old.jsonl to January 2026.
  const old = new Date(2026, 0, 1)
  utimesSync(join(FIXTURE_PROJECTS, '-fx-proj-a', 'old.jsonl'), old, old)
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  rmSync(tmp, { recursive: true, force: true })
})

async function summariesFor(sinceMs: number) {
  const listed = await listClaudeFiles(FIXTURE_PROJECTS, sinceMs)
  const inputs = []
  for (const ref of listed.files) inputs.push({ ref, summary: await readClaudeFile(ref.file) })
  return { listed, inputs }
}

describe('claude source', () => {
  it('ai-title wins (last)', async () => {
    const { inputs } = await summariesFor(new Date(2026, 8, 1).getTime())
    const { sessions } = toSourceSessions(inputs, resolveRoot, notExcluded)
    const s1 = sessions.find((s) => s.sessionId === 's1')
    expect(s1).toMatchObject({ title: 'Fix login', titleKind: 'ai-title', source: 'claude' })
    expect(s1?.project.key).toBe('/fx/proj-a')
  })

  it('first real prompt fallback skips command text', async () => {
    const { inputs } = await summariesFor(new Date(2026, 8, 1).getTime())
    const { sessions } = toSourceSessions(inputs, resolveRoot, notExcluded)
    const s2 = sessions.find((s) => s.sessionId === 's2')
    expect(s2).toMatchObject({ title: 'Fix the login bug', titleKind: 'first-prompt' })
  })

  it('falls back to Claude session <last8> when there is nothing to show', async () => {
    const file = join(tmp, 'abcdefgh12345678.jsonl')
    writeFileSync(file, JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: '/fx/proj-a', message: { role: 'user', content: '<caveat>x</caveat>' } }) + '\n')
    const ref: ClaudeFileRef = { file, sessionId: 'abcdefgh12345678', subagent: false, dirName: '-fx-proj-a', size: 0, mtimeMs: 0 }
    const { sessions } = toSourceSessions([{ ref, summary: await readClaudeFile(file) }], resolveRoot, notExcluded)
    expect(sessions[0]).toMatchObject({ title: 'Claude session 12345678', titleKind: 'fallback' })
  })

  it('malformed line skipped', async () => {
    const { inputs } = await summariesFor(new Date(2026, 8, 1).getTime())
    const s2 = inputs.find((i) => i.ref.sessionId === 's2')!
    expect([...s2.summary.cwdPoints.values()].flat()).toEqual([at(14, 0), at(14, 10)])
  })

  it('sidechain counts time not title', async () => {
    const { inputs } = await summariesFor(new Date(2026, 8, 1).getTime())
    const { sessions } = toSourceSessions(inputs, resolveRoot, notExcluded)
    const s1 = sessions.filter((s) => s.sessionId === 's1')
    expect(s1).toHaveLength(1)
    expect(s1[0]?.points).toEqual([at(9, 0), at(9, 20), at(9, 30), at(9, 50)])
    expect(s1[0]?.title).not.toContain('Subagent')
  })

  it('old file skipped by mtime', async () => {
    const { listed } = await summariesFor(new Date(2026, 8, 1).getTime())
    expect(listed.files.map((f) => f.file.split('/').pop()).sort()).toEqual(['agent-x.jsonl', 's1.jsonl', 's2.jsonl'])
    const all = await listClaudeFiles(FIXTURE_PROJECTS, 0)
    expect(all.files.map((f) => f.file.split('/').pop())).toContain('old.jsonl')
  })

  it('long line skipped and counted, neighbours kept', async () => {
    const file = join(tmp, 'long.jsonl')
    const line = (m: number) => JSON.stringify({ type: 'user', timestamp: new Date(2026, 8, 30, 11, m).toISOString(), cwd: '/fx/proj-a', sessionId: 'long' })
    writeFileSync(file, `${line(0)}\n${'x'.repeat(1_500_000)}\n${line(5)}\n`)
    const s = await readClaudeFile(file)
    expect(s.skippedLongLines).toBe(1)
    expect([...s.cwdPoints.get('/fx/proj-a')!]).toEqual([at(11, 0), at(11, 5)])
  })

  it('missing dir yields found:false', async () => {
    const r = await listClaudeFiles(join(tmp, 'nope'), 0)
    expect(r).toEqual({ found: false, reason: 'missing', files: [], unreadable: 0, broken: 0 })
  })

  it('symlinked transcripts are refused', async () => {
    const dir = join(tmp, 'sym', '-fx-proj-a')
    const real = join(tmp, 'real.jsonl')
    writeFileSync(real, '{"type":"user","timestamp":"2026-09-30T10:00:00+02:00","cwd":"/fx/proj-a"}\n')
    mkdirSync(dir, { recursive: true })
    symlinkSync(real, join(dir, 'link.jsonl'))
    const r = await listClaudeFiles(join(tmp, 'sym'), 0)
    expect(r).toEqual({ found: true, files: [], unreadable: 0, broken: 0 })
    expect((await readClaudeFile(join(dir, 'link.jsonl'))).cwdPoints.size).toBe(0)
  })

  it('excluded projects are dropped and counted', async () => {
    const { inputs } = await summariesFor(new Date(2026, 8, 1).getTime())
    const r = toSourceSessions(inputs, resolveRoot, (p) => p.startsWith('/fx/proj-b'))
    expect(r.sessions.map((s) => s.sessionId)).toEqual(['s1'])
    expect(r.excluded).toBe(1)
  })

  it('cache serves a stable listing for 5 s, then picks up a grown file', async () => {
    const root = join(tmp, 'cache-projects')
    const dir = join(root, '-fx-proj-a')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'c1.jsonl')
    const line = (m: number) => JSON.stringify({ type: 'user', timestamp: new Date(2026, 8, 30, 12, m).toISOString(), cwd: '/fx/proj-a', message: { role: 'user', content: 'hi' } })
    writeFileSync(file, `${line(0)}\n`)
    let t = 1_000_000
    const cache = createClaudeCache()
    const opts = { projectsDir: root, sinceMs: 0, resolve: resolveRoot, isExcluded: notExcluded, cache, now: () => t }
    const first = await readClaudeSessions(opts)
    expect(first.sessions[0]?.points).toEqual([at(12, 0)])
    appendFileSync(file, `${line(5)}\n`)
    t += 1000
    expect((await readClaudeSessions(opts)).sessions[0]?.points).toEqual([at(12, 0)])
    t += 5000
    expect((await readClaudeSessions(opts)).sessions[0]?.points).toEqual([at(12, 0), at(12, 5)])
  })

  it('readClaudeSessions composes list, read and group', async () => {
    const r = await readClaudeSessions({ projectsDir: FIXTURE_PROJECTS, sinceMs: new Date(2026, 8, 1).getTime(), resolve: resolveRoot, isExcluded: notExcluded })
    expect(r.found).toBe(true)
    expect(r.sessions.map((s) => `${s.project.key}:${s.sessionId}`).sort()).toEqual(['/fx/proj-a:s1', '/fx/proj-b:s2'])
    expect(r.sessions.every((s) => s.points.every((p) => p % MIN === 0))).toBe(true)
  })
})

describe('claude source diagnostics (REM-FIX 2)', () => {
  const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0
  const locked: string[] = []
  afterEach(() => {
    for (const p of locked.splice(0)) chmodSync(p, 0o755)
  })
  const lock = (p: string, mode: number) => { chmodSync(p, mode); locked.push(p) }

  it('counts malformed and non-object lines next to skippedLongLines', async () => {
    const { inputs } = await summariesFor(new Date(2026, 8, 1).getTime())
    const s2 = inputs.find((i) => i.ref.sessionId === 's2')!
    expect(s2.summary.malformedLines).toBe(1)
    const file = join(tmp, 'mal.jsonl')
    writeFileSync(file, '[1,2]\n{"type":"user","timestamp":"2026-09-30T10:00:00+02:00","cwd":"/fx/proj-a"}\n{"truncated":\n')
    expect((await readClaudeFile(file)).malformedLines).toBe(2)
  })

  it('readClaudeSessions sums malformedLines across files', async () => {
    const r = await readClaudeSessions({ projectsDir: FIXTURE_PROJECTS, sinceMs: new Date(2026, 8, 1).getTime(), resolve: resolveRoot, isExcluded: notExcluded })
    expect(r.malformedLines).toBe(1)
    expect(r.skippedLongLines).toBe(0)
  })

  it('a cwd containing a NUL byte is rejected and counted, never used as a path', async () => {
    const file = join(tmp, 'nul.jsonl')
    writeFileSync(file, JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: '/a/b\u0000x', sessionId: 'nul' }) + '\n')
    const s = await readClaudeFile(file)
    expect([...s.cwdPoints.keys()].some((k) => k.includes('\u0000'))).toBe(false)
    expect(s.malformedLines).toBe(1)
  })

  it.skipIf(!canChmod)('unreadable projects dir is reported as unreadable, not missing; status agrees', async () => {
    const root = join(tmp, 'locked-projects')
    mkdirSync(join(root, '-fx-proj-a'), { recursive: true })
    lock(root, 0o000)
    expect(await listClaudeFiles(root, 0)).toEqual({ found: false, reason: 'unreadable', files: [], unreadable: 0, broken: 0 })
    expect(await claudeProjectsStatus(root)).toEqual({ found: false, reason: 'unreadable' })
    expect(await claudeProjectsStatus(join(tmp, 'nope'))).toEqual({ found: false, reason: 'missing' })
  })

  it.skipIf(!canChmod)('counts unreadable project sub-directories and unreadable transcript files', async () => {
    const root = join(tmp, 'partial-projects')
    const okDir = join(root, '-fx-proj-a')
    const badDir = join(root, '-fx-proj-b')
    mkdirSync(okDir, { recursive: true })
    mkdirSync(badDir, { recursive: true })
    const line = JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: '/fx/proj-a', message: { role: 'user', content: 'hi' } }) + '\n'
    writeFileSync(join(okDir, 'good.jsonl'), line)
    writeFileSync(join(okDir, 'secret.jsonl'), line)
    writeFileSync(join(badDir, 'x.jsonl'), line)
    lock(join(okDir, 'secret.jsonl'), 0o000)
    lock(badDir, 0o000)
    const r = await readClaudeSessions({ projectsDir: root, sinceMs: 0, resolve: resolveRoot, isExcluded: notExcluded })
    expect(r.found).toBe(true)
    expect(r.sessions.map((s) => s.sessionId)).toEqual(['good'])
    expect(r.unreadable).toBe(2)
  })
})

describe('claude source: titles, broken dirs and day scoping (REM-FIX 3)', () => {
  const user = (over: Record<string, unknown>) => JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: '/fx/proj-a', ...over }) + '\n'

  it('meta and compact-summary user lines are never the first-prompt title', async () => {
    const file = join(tmp, 'meta.jsonl')
    writeFileSync(file,
      user({ isMeta: true, message: { role: 'user', content: 'meta caveat text' } })
      + user({ isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation' } })
      + user({ message: { role: 'user', content: 'the real first prompt' } }))
    expect((await readClaudeFile(file)).firstPrompt).toBe('the real first prompt')
    const onlyMeta = join(tmp, 'only-meta.jsonl')
    writeFileSync(onlyMeta, user({ isMeta: true, message: { role: 'user', content: 'meta only' } }))
    expect((await readClaudeFile(onlyMeta)).firstPrompt).toBeUndefined()
  })

  it('a projects dir that is a symlink loop is reported as broken, for both list and status', async () => {
    const loop = join(tmp, 'loop-projects')
    symlinkSync('loop-projects', loop)
    expect(await listClaudeFiles(loop, 0)).toEqual({ found: false, reason: 'broken', files: [], unreadable: 0, broken: 0 })
    expect(await claudeProjectsStatus(loop)).toEqual({ found: false, reason: 'broken' })
  })

  it('an over-long path name is broken too, but an unexpected error class still throws', async () => {
    const long = join(tmp, 'x'.repeat(300))
    expect(await claudeProjectsStatus(long)).toEqual({ found: false, reason: 'broken' })
    await expect(claudeProjectsStatus(join(tmp, 'a\u0000b'))).rejects.toThrow()
    await expect(listClaudeFiles(join(tmp, 'a\u0000b'), 0)).rejects.toThrow()
  })

  it('excluded-project and diagnostic counts only include files that contribute to the requested day', async () => {
    const root = join(tmp, 'scoped-projects')
    const dir = join(root, '-fx-proj-a')
    mkdirSync(dir, { recursive: true })
    const day = (date: string, extra: Record<string, unknown> = {}) => user({ timestamp: `${date}T10:00:00+02:00`, ...extra })
    writeFileSync(join(dir, 'today.jsonl'), day('2026-09-30') + '{"broken":\n')
    // A later-day file: its own malformed line and an excluded project must not leak into 2026-09-30.
    writeFileSync(join(dir, 'later.jsonl'), day('2026-10-01', { cwd: '/fx/proj-b' }) + '{"broken2":\n')
    const start = new Date(2026, 8, 30).getTime()
    const end = new Date(2026, 9, 1).getTime()
    const scoped = await readClaudeSessions({ projectsDir: root, sinceMs: start, untilMs: end, resolve: resolveRoot, isExcluded: (p) => p.startsWith('/fx/proj-b') })
    expect(scoped.excluded).toBe(0)
    expect(scoped.malformedLines).toBe(1)
    expect(scoped.sessions.map((s) => s.sessionId)).toEqual(['today'])
    const oct1 = await readClaudeSessions({ projectsDir: root, sinceMs: end, untilMs: new Date(2026, 9, 2).getTime(), resolve: resolveRoot, isExcluded: (p) => p.startsWith('/fx/proj-b') })
    expect(oct1.excluded).toBe(1)
  })

  it('an excluded project that has points on the requested day is still counted', async () => {
    const root = join(tmp, 'scoped-excluded')
    const dir = join(root, '-fx-proj-b')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'b.jsonl'), user({ cwd: '/fx/proj-b' }))
    const r = await readClaudeSessions({ projectsDir: root, sinceMs: new Date(2026, 8, 30).getTime(), untilMs: new Date(2026, 9, 1).getTime(), resolve: resolveRoot, isExcluded: (p) => p.startsWith('/fx/proj-b') })
    expect(r.excluded).toBe(1)
  })
})

describe('claude source: broken entries and empty-cwd files (REM-FIX 4)', () => {
  it('a symlink-loop project dir and a symlink-loop subdir are skipped and counted, not thrown', async () => {
    const root = join(tmp, 'loop-entries')
    const dir = join(root, '-fx-proj-a')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'good.jsonl'), JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: '/fx/proj-a' }) + '\n')
    symlinkSync('-loop', join(root, '-loop'))
    symlinkSync('spin', join(dir, 'spin'))
    const listed = await listClaudeFiles(root, 0)
    expect(listed.found).toBe(true)
    expect(listed.files.map((f) => f.sessionId)).toEqual(['good'])
    expect(listed.broken).toBe(2)
    const r = await readClaudeSessions({ projectsDir: root, sinceMs: 0, resolve: resolveRoot, isExcluded: notExcluded })
    expect(r.broken).toBe(2)
    expect(r.sessions.map((s) => s.sessionId)).toEqual(['good'])
  })

  it('a file whose lines are all malformed still reports its diagnostics on the day it was modified', async () => {
    const root = join(tmp, 'empty-cwd')
    const dir = join(root, '-fx-proj-a')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'junk.jsonl')
    writeFileSync(file, '{"broken":\n[1]\n' + '{"x":"' + 'y'.repeat(1_000_001) + '"}\n')
    const mtime = new Date(2026, 8, 30, 12, 0)
    utimesSync(file, mtime, mtime)
    const start = new Date(2026, 8, 30).getTime()
    const end = new Date(2026, 9, 1).getTime()
    const same = await readClaudeSessions({ projectsDir: root, sinceMs: start, untilMs: end, resolve: resolveRoot, isExcluded: notExcluded })
    expect(same.malformedLines).toBe(2)
    expect(same.skippedLongLines).toBe(1)
    const later = await readClaudeSessions({ projectsDir: root, sinceMs: end, untilMs: new Date(2026, 9, 2).getTime(), resolve: resolveRoot, isExcluded: notExcluded })
    expect(later.malformedLines).toBe(0)
  })
})

describe('claude source: diagnostics window for files without usable points (P3 carry-in)', () => {
  const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0
  const start = new Date(2026, 8, 30).getTime()
  const end = new Date(2026, 9, 1).getTime()
  const junk = '{"broken":\n[1]\n'
  const locked: string[] = []
  afterEach(() => {
    for (const p of locked.splice(0)) chmodSync(p, 0o644)
  })

  function rootWith(name: string, file: string, body: string, mtime: Date): string {
    const root = join(tmp, name)
    const dir = join(root, '-fx-proj-a')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, file), body)
    utimesSync(join(dir, file), mtime, mtime)
    return root
  }
  const dayNotes = (root: string) => readClaudeSessions({ projectsDir: root, sinceMs: start, untilMs: end, resolve: resolveRoot, isExcluded: notExcluded })

  it('a points-less file modified the day before is not reported for the day', async () => {
    const root = rootWith('pl-prev', 'junk.jsonl', junk, new Date(2026, 8, 29, 12, 0))
    const r = await dayNotes(root)
    expect(r.malformedLines).toBe(0)
  })

  it('a points-less file modified the day after is not reported for the day (strict [start, end))', async () => {
    const root = rootWith('pl-next', 'junk.jsonl', junk, new Date(2026, 9, 1, 12, 0))
    expect((await dayNotes(root)).malformedLines).toBe(0)
  })

  it('a points-less file modified inside the day is reported, including at its first millisecond', async () => {
    expect((await dayNotes(rootWith('pl-in', 'junk.jsonl', junk, new Date(start)))).malformedLines).toBe(2)
  })

  it.skipIf(!canChmod)('an unreadable file modified the next day still counts for the earlier day (24h lookahead kept)', async () => {
    const root = rootWith('unread-next', 'secret.jsonl', '{}\n', new Date(2026, 9, 1, 12, 0))
    const file = join(root, '-fx-proj-a', 'secret.jsonl')
    chmodSync(file, 0o000)
    locked.push(file)
    expect((await dayNotes(root)).unreadable).toBe(1)
  })
})
