import { describe, it, expect, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { createRecaps } from './service-recaps.js'
import type { RecapExec } from './recap-cli.js'
import type { DayPayload, ProjectDay, RecapState, TaskView } from './types.js'
import { fixtureDeps, fixtureNow, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// The 120 s hold is kept per date|projectKey in a bounded map. These specs drive attachDay with hand-made payloads
// (so `partial` and `indexing.done` are exact) and an injected clock, and pin when an entry must be forgotten:
// (a) once the index is done (a stale start must not release a later hold early), (b) once the run is queued.

const DATE = '2026-09-30'
const CAP_MS = 120_000
const WAITING: RecapState = { status: 'unavailable', reason: 'waiting for older history to finish loading' }
afterAll(() => { for (const d of fixtureTmpRoots) rmSync(d, { recursive: true, force: true }) })

const exec: RecapExec = (_f, _a, _o, cb) => {
  setImmediate(() => cb(null, 'Worked on it.', ''))
  return undefined
}

function project(key: string, titles: string[]): ProjectDay {
  const p = { key, name: key.split('/').pop()!, path: key }
  const tasks: TaskView[] = titles.map((t, i) => ({ id: `${key}-${i}`, kind: 'derived', title: t, titleKind: 'ai-title', status: 'Done', project: p, sources: ['claude'], firstTs: 1, lastTs: 2 + i }))
  return { project: p, activeMs: 60_000, sessions: [], tasks, recap: { status: 'none' } }
}

function payload(projects: ProjectDay[], indexingDone: boolean): DayPayload {
  return {
    date: DATE, timeZone: 'UTC', dayStart: 0, dayEnd: 1, activeMs: 0, wallActiveMs: 0, projects, hiddenCount: 0, unattributedCount: 0, partial: false, generatedAt: '',
    diagnostics: { sources: {}, excludedProjects: 0, logProblems: [], indexing: { done: indexingDone, percent: indexingDone ? 100 : 40 } },
  } as unknown as DayPayload
}

const recapOf = (d: DayPayload, key: string): RecapState => d.projects.find((p) => p.project.key === key)!.recap
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

describe('the hold map forgets an entry when it must', () => {
  it('(a) done, then not done again: the new hold lasts a fresh 120 s, not what is left of the old one', async () => {
    let now = fixtureNow()
    const recaps = createRecaps(fixtureDeps({ recapCli: 'claude', recapExec: exec, now: () => now }))
    // 20 filler projects use up the hourly cap, so K's run is refused ('capped') once the gate opens: its entry is not removed by the enqueue.
    const fillers = Array.from({ length: 20 }, (_, i) => project(`/fx/filler-${i}`, [`Filler ${i}`]))
    const k = project('/fx/k', ['K work'])
    const all = [...fillers, k]
    expect(recapOf(recaps.attachDay(payload(all, false)), '/fx/k')).toEqual(WAITING) // hold starts at t0
    now += 10_000
    const opened = recaps.attachDay(payload(all, true)) // done: the gate opens; the cap refuses K
    expect(recapOf(opened, '/fx/k')).toMatchObject({ status: 'failed' })
    now += CAP_MS + 10_000 // 130 s after t0, indexing is unsettled again
    expect(recapOf(recaps.attachDay(payload(all, false)), '/fx/k')).toEqual(WAITING)
    await recaps.idle()
    recaps.close()
  })

  it('(b) after a queued run the entry is gone: a later unsettled state with a changed signature holds the full 120 s from its own first request', async () => {
    let now = fixtureNow()
    const recaps = createRecaps(fixtureDeps({ recapCli: 'claude', recapExec: exec, now: () => now }))
    const v1 = [project('/fx/k', ['K work'])]
    expect(recapOf(recaps.attachDay(payload(v1, false)), '/fx/k')).toEqual(WAITING) // t0
    now += CAP_MS
    expect(recapOf(recaps.attachDay(payload(v1, false)), '/fx/k')).toEqual({ status: 'pending' }) // cap reached: queued
    await recaps.idle()
    await tick()
    expect(recapOf(recaps.attachDay(payload(v1, false)), '/fx/k')).toMatchObject({ status: 'ready' })
    // New work arrives: another signature, so the cache misses and the gate is consulted again, from scratch.
    const v2 = [project('/fx/k', ['K work', 'New report'])]
    now += 10_000
    expect(recapOf(recaps.attachDay(payload(v2, false)), '/fx/k')).toEqual(WAITING) // its first request
    now += CAP_MS - 1_000
    expect(recapOf(recaps.attachDay(payload(v2, false)), '/fx/k')).toEqual(WAITING) // 119 s after ITS first request
    now += 1_000
    expect(recapOf(recaps.attachDay(payload(v2, false)), '/fx/k')).toEqual({ status: 'pending' })
    await recaps.idle()
    recaps.close()
  })
})
