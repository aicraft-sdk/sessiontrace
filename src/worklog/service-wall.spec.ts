import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { createWorklogService } from './service.js'
import { fixtureDeps } from '../__fixtures__/worklog/fixture-deps.js'
import { at, newClaudeDir, writeTranscript } from '../__fixtures__/worklog/claude-gen.js'

const MIN = 60_000
const made: string[] = []
let prevTz: string | undefined

beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('wall-clock active time (union of minutes across projects)', () => {
  it('overlapping projects: per-project sum counts the overlap twice, wallActiveMs once', async () => {
    const dir = newClaudeDir(made)
    // A: 08:55-09:10 (15 min). B: 09:00-09:30 (30 min). Union 08:55-09:30 = 35 min, sum 45 min.
    writeTranscript(dir, '/gen/a', 'a1', [at('2026-09-30', 9, 0), at('2026-09-30', 9, 10)])
    writeTranscript(dir, '/gen/b', 'b1', [at('2026-09-30', 9, 5), at('2026-09-30', 9, 30)])
    const day = await createWorklogService(fixtureDeps({ claudeDir: dir })).day('2026-09-30', [])
    expect(day.projects.map((p) => [p.project.key, p.activeMs])).toEqual([['/gen/b', 30 * MIN], ['/gen/a', 15 * MIN]])
    expect(day.activeMs).toBe(45 * MIN)
    expect(day.wallActiveMs).toBe(35 * MIN)
  })

  it('hidden projects leave the union: wallActiveMs follows what is shown', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/gen/a', 'a1', [at('2026-09-30', 9, 0), at('2026-09-30', 9, 10)])
    writeTranscript(dir, '/gen/b', 'b1', [at('2026-09-30', 9, 5), at('2026-09-30', 9, 30)])
    const day = await createWorklogService(fixtureDeps({ claudeDir: dir })).day('2026-09-30', ['/gen/b'])
    expect(day.activeMs).toBe(15 * MIN)
    expect(day.wallActiveMs).toBe(15 * MIN)
  })

  it('an empty day has wallActiveMs 0', async () => {
    const dir = newClaudeDir(made)
    const day = await createWorklogService(fixtureDeps({ claudeDir: dir })).day('2026-09-30', [])
    expect(day.wallActiveMs).toBe(0)
  })

  it('the 23 h spring-forward day (2026-03-29): real elapsed minutes, overlap counted once', async () => {
    const dir = newClaudeDir(made)
    // 01:30 CET = 00:30Z; 03:10 CEST = 01:10Z (40 real minutes later, one session 00:25Z-01:10Z = 45 min).
    // B: 03:00 CEST = 01:00Z, a 5-minute session fully inside A.
    writeTranscript(dir, '/gen/a', 'a1', [Date.UTC(2026, 2, 29, 0, 30), Date.UTC(2026, 2, 29, 1, 10)])
    writeTranscript(dir, '/gen/b', 'b1', [Date.UTC(2026, 2, 29, 1, 0)])
    const day = await createWorklogService(fixtureDeps({ claudeDir: dir })).day('2026-03-29', [])
    expect(day.dayEnd - day.dayStart).toBe(23 * 60 * MIN)
    expect(day.activeMs).toBe(50 * MIN)
    expect(day.wallActiveMs).toBe(45 * MIN)
  })

  it('the 25 h fall-back day (2026-10-25): the repeated 02:30 hour is two distinct instants', async () => {
    const dir = newClaudeDir(made)
    // 02:30 CEST = 00:30Z and 02:30 CET = 01:30Z: 60 real minutes apart, so two 5-minute sessions of different projects.
    writeTranscript(dir, '/gen/a', 'a1', [Date.UTC(2026, 9, 25, 0, 30)])
    writeTranscript(dir, '/gen/b', 'b1', [Date.UTC(2026, 9, 25, 1, 30)])
    // Same minute in a third project: overlaps A completely.
    writeTranscript(dir, '/gen/c', 'c1', [Date.UTC(2026, 9, 25, 0, 30)])
    const day = await createWorklogService(fixtureDeps({ claudeDir: dir })).day('2026-10-25', [])
    expect(day.dayEnd - day.dayStart).toBe(25 * 60 * MIN)
    expect(day.activeMs).toBe(15 * MIN)
    expect(day.wallActiveMs).toBe(10 * MIN)
  })
})
