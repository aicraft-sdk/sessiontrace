import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService } from './service.js'
import type { RecapExec } from './recap-cli.js'
import type { DayPayload, WeekPayload } from './types.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// The recap signature must not depend on how a project is DISPLAYED. The display name is disambiguated over the
// projects of the request (one day for day.json, seven days for week.json), so the same project is `foo` in one view
// and `a/foo` in the other. Signing the stable project key keeps day.json and the Week peek in agreement.

const DAY = '2026-09-30'
const MONDAY = '2026-09-28'
const made: string[] = []
const cacheDirs = new Map<string, string>()
let prevTz: string | undefined
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

/** A Claude projects dir with one transcript per [cwd, local date]; every one carries an ai-title, so each is eligible for a recap. */
function transcripts(dir: string, entries: Array<[string, string]>): void {
  entries.forEach(([cwd, date], i) => {
    const sub = join(dir, 'projects', cwd.replace(/\//g, '-'))
    mkdirSync(sub, { recursive: true })
    const at = (hhmm: string): string => `${date}T${hhmm}:00+02:00`
    writeFileSync(join(sub, `s${i}.jsonl`), [
      { type: 'user', timestamp: at('09:00'), cwd, sessionId: `s${i}`, message: { role: 'user', content: 'Please work' } },
      { type: 'ai-title', aiTitle: `Work in ${cwd.slice(1).replace(/\//g, '_')}`, sessionId: `s${i}` },
      { type: 'assistant', timestamp: at('09:30'), cwd, sessionId: `s${i}`, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  })
}

function setup() {
  const claudeDir = mkdtempSync(join(tmpdir(), 'tt-keyed-claude-'))
  made.push(claudeDir)
  const calls: string[] = []
  const exec: RecapExec = (_f, args, _o, cb) => {
    calls.push(String(args.at(-1)))
    setImmediate(() => cb(null, 'Worked on the project.', ''))
    return undefined
  }
  const cacheDir = mkdtempSync(join(tmpdir(), 'tt-keyed-cache-'))
  made.push(cacheDir)
  cacheDirs.set(claudeDir, cacheDir)
  const svc = createWorklogService(fixtureDeps({ recapCli: 'claude', recapExec: exec, claudeDir, cacheDir, recapCwd: join(claudeDir, 'recap-cwd') }), { background: false })
  return { claudeDir, calls, svc }
}

const byKey = (d: DayPayload, key: string) => d.projects.find((p) => p.project.key === key)!
const weekRow = (w: WeekPayload) => w.days.find((d) => d.date === DAY)!

describe('the recap signature is keyed on the project key, not its display name', () => {
  it('a same-basename project on another day of the week does not hide the cached day recap from the Week row, and opening the day again starts no second run', async () => {
    const { claudeDir, calls, svc } = setup()
    transcripts(claudeDir, [['/fx/a/foo', DAY], ['/fx/b/foo', '2026-09-29']])
    const first = await svc.day(DAY, [])
    expect(byKey(first, '/fx/a/foo').project.name).toBe('foo') // one project that day: the short name
    expect(byKey(first, '/fx/a/foo').recap).toEqual({ status: 'pending' })
    await svc.settled()
    expect(byKey(await svc.day(DAY, []), '/fx/a/foo').recap).toMatchObject({ status: 'ready' })
    expect(calls).toHaveLength(1)
    // The week names the same project differently (two foo in the window) but must find the cached recap.
    const week = await svc.week(MONDAY, [])
    expect(weekRow(week).recap).toMatchObject({ status: 'ready', text: 'Worked on the project.' })
    // Opening the day again is served from the cache.
    expect(byKey(await svc.day(DAY, []), '/fx/a/foo').recap).toMatchObject({ status: 'ready' })
    await svc.settled()
    expect(calls).toHaveLength(1)
    svc.close()
  })

  it('a late project with the same basename renames the first one on screen but does not change its signature (no extra run)', async () => {
    const { claudeDir, calls, svc } = setup()
    transcripts(claudeDir, [['/fx/a/foo', DAY]])
    await svc.day(DAY, [])
    await svc.settled()
    expect(byKey(await svc.day(DAY, []), '/fx/a/foo').recap).toMatchObject({ status: 'ready' })
    expect(calls).toHaveLength(1)
    svc.close()
    // History for /fx/c/foo lands later (a slow index, a Cursor chat): a fresh service over the same cache dir and
    // recap store sees both projects, which are now both `foo` on the day and get disambiguated.
    transcripts(claudeDir, [['/fx/c/foo', DAY]])
    const later = createWorklogService(fixtureDeps({ recapCli: 'claude', recapExec: (_f, args, _o, cb) => { calls.push(String(args.at(-1))); setImmediate(() => cb(null, 'Worked on the project.', '')); return undefined }, claudeDir, cacheDir: cacheDirs.get(claudeDir)!, recapCwd: join(claudeDir, 'recap-cwd') }), { background: false })
    const after = await later.day(DAY, [])
    expect(after.projects.map((p) => p.project.key)).toContain('/fx/c/foo')
    expect(byKey(after, '/fx/a/foo').project.name).not.toBe('foo') // renamed on screen
    expect(byKey(after, '/fx/a/foo').recap).toMatchObject({ status: 'ready' }) // same signature: still the cached recap
    await later.settled()
    // Only the new project may have started a run, never a second one for /fx/a/foo.
    expect(calls.filter((c) => c.includes('Work in fx_a_foo'))).toHaveLength(1)
    later.close()
  })
})
