import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService } from './service.js'
import { appendEvent } from './store.js'
import { RECAP_STORE_FILE } from './recap-store.js'
import type { RecapExec } from './recap-cli.js'
import type { DayPayload } from './types.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// Recap run lifecycle: the configured model, shutdown aborts and hung children (REM-FIX 1 of Phase 6).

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
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

function mk(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

interface Stub { exec: RecapExec; calls: Array<{ file: string; args: string[] }>; maxActive: () => number }

function stub(): Stub {
  const calls: Stub['calls'] = []
  const exec: RecapExec = (file, args, _opts, cb) => {
    calls.push({ file, args: [...args] })
    setImmediate(() => cb(null, 'Fixed the login flow.', ''))
    return undefined
  }
  return { exec, calls, maxActive: () => 1 }
}

function recapDeps(s: Stub, over: Parameters<typeof fixtureDeps>[0] = {}) {
  return fixtureDeps({ recapCli: 'claude', recapExec: s.exec, recapCwd: join(mk('tt-recap-cwd-'), 'cwd'), ...over })
}

async function reportTask(file: string, id: string, path: string, title: string, summary: string, minute: number): Promise<void> {
  const project = { name: path.split('/').pop()!, path }
  await appendEvent(file, { taskID: id, timestamp: new Date(2026, 8, 30, 12, minute).toISOString(), kind: 'task.started', project, taskTitle: title, source: { tool: 'claude' } })
  await appendEvent(file, { taskID: id, timestamp: new Date(2026, 8, 30, 12, minute, 30).toISOString(), kind: 'task.reported', project, source: { tool: 'claude' }, summary })
}

const projA = (d: DayPayload) => d.projects.find((p) => p.project.key === '/fx/proj-a')!

describe('model in the signature', () => {
  it('changing the configured model makes a cached recap pending again', async () => {
    const s = stub()
    const cacheDir = mk('tt-recap-model-')
    const a = createWorklogService(recapDeps(s, { cacheDir, recapModel: 'haiku' }), { background: false })
    await a.day(DATE, [])
    await a.settled()
    expect(projA(await a.day(DATE, [])).recap.status).toBe('ready')
    a.close()
    const b = createWorklogService(recapDeps(s, { cacheDir, recapModel: 'sonnet' }), { background: false })
    const bDay = await b.day(DATE, [])
    expect(bDay.partial).toBe(false)
    expect(projA(bDay).recap).toEqual({ status: 'pending' })
    await b.settled()
    expect(s.calls).toHaveLength(2)
    b.close()
  })
})

describe('shutdown and hung children', () => {
  /** An exec that only ends when the abort signal fires (a real CLI killed on shutdown). */
  function abortOnly(calls: string[]): RecapExec {
    return (file, _args, opts, cb) => {
      calls.push(file)
      opts.signal?.addEventListener('abort', () => cb(new Error('The operation was aborted'), '', ''))
      return undefined
    }
  }
  const tick = () => new Promise<void>((r) => setImmediate(r))

  it('a shutdown abort is not cached as a failure and is not logged: a fresh service on the same cache dir retries the key', async () => {
    const cacheDir = mk('tt-recap-shutdown-')
    const calls: string[] = []
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const a = createWorklogService(recapDeps({ exec: abortOnly(calls), calls: [], maxActive: () => 0 }, { cacheDir }), { background: false })
      expect(projA(await a.day(DATE, [])).recap).toEqual({ status: 'pending' })
      while (calls.length < 1) await tick()
      a.close()
      await a.settled()
      expect(errSpy).not.toHaveBeenCalled()
      expect(existsSync(join(cacheDir, RECAP_STORE_FILE))).toBe(false)
      const s = stub()
      const b = createWorklogService(recapDeps(s, { cacheDir }), { background: false })
      expect(projA(await b.day(DATE, [])).recap).toEqual({ status: 'pending' })
      await b.settled()
      expect(projA(await b.day(DATE, [])).recap).toMatchObject({ status: 'ready' })
      b.close()
    } finally {
      errSpy.mockRestore()
    }
  })

  it('a child that never answers is killed by the watchdog, recorded as failed, and the queue moves on to the next key', async () => {
    const file = join(mk('tt-recap-hung-'), 'events.jsonl')
    await reportTask(file, 'h1', '/fx/proj-hung', 'Hung task', 'work', 1)
    const kills: unknown[] = []
    const calls: string[] = []
    const exec: RecapExec = (file2, _args, _opts, cb) => {
      calls.push(file2)
      if (calls.length === 1) return { kill: (sig: unknown) => { kills.push(sig); return true } }
      setImmediate(() => cb(null, 'Fixed the login flow.', ''))
      return undefined
    }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const svc = createWorklogService(recapDeps({ exec, calls: [], maxActive: () => 0 }, { reportLogFile: file }), { background: false })
    try {
      const day = await svc.day(DATE, [])
      expect(day.partial).toBe(false)
      expect(day.projects.filter((p) => p.recap.status === 'pending')).toHaveLength(2)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      while (calls.length < 1) await tick()
      await vi.advanceTimersByTimeAsync(70_000)
      await svc.settled()
      expect(calls).toHaveLength(2)
      expect(kills).toEqual(['SIGKILL'])
      const after = await svc.day(DATE, [])
      const states = after.projects.map((p) => p.recap).filter((r) => r.status === 'ready' || r.status === 'failed')
      expect(states.map((r) => r.status).sort()).toEqual(['failed', 'ready'])
      expect(states.find((r) => r.status === 'failed')).toEqual({ status: 'failed', reason: 'recap CLI failed' })
    } finally {
      vi.useRealTimers()
      errSpy.mockRestore()
      svc.close()
    }
  })
})
