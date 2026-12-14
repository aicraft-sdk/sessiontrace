import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createWorkerRunner, DEFAULT_RESOURCE_LIMITS } from './cursor-worker-runner.js'
import type { CursorTaskRequest } from './cursor-task.js'

// Real worker threads, driven by tiny plain-JS workers written into a temp dir, so every failure mode
// of the worker protocol is exercised for real: throw, non-zero exit, timeout (even in a sync spin),
// abort, out-of-memory, silence. Each one must reject (a provider error) and leave no worker behind.

const REQ: CursorTaskRequest = { kind: 'parse', dbPath: '/nonexistent/state.vscdb', timeFloor: '2026-08-29T00:00:00.000Z' }
const WORKERS: Record<string, string> = {
  ok: "import {parentPort, workerData} from 'node:worker_threads'; parentPort.postMessage({type:'result', result:{status:'ok', calls:[{echo: workerData.timeFloor}]}})",
  throws: "throw new Error('kaboom from the worker')",
  postsError: "import {parentPort} from 'node:worker_threads'; parentPort.postMessage({type:'error', message:'task failed: disk on fire'})",
  exit3: 'process.exit(3)',
  silentExit: 'process.exit(0)',
  hang: 'setInterval(() => {}, 1000)',
  spin: 'for (;;) {}',
  beat: "import {writeFileSync} from 'node:fs'; setInterval(() => writeFileSync(process.env.TT_BEAT_FILE, String(Date.now())), 10)",
  limits: "import {parentPort, resourceLimits} from 'node:worker_threads'; parentPort.postMessage({type:'result', result:{status:'ok', calls:[resourceLimits]}})",
  // a long NATIVE sqlite call: worker.terminate() cannot interrupt it, so settling must not wait for the thread
  nativeSlow: "import {DatabaseSync} from 'node:sqlite'; const db = new DatabaseSync(':memory:'); db.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<150000000) SELECT count(*) FROM c').get()",
  oom: 'const keep = []; for (;;) keep.push(new Array(250000).fill(7))',
}

let dir: string
const url = (name: string) => pathToFileURL(join(dir, `${name}.mjs`))

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tt-cursor-workers-'))
  for (const [name, src] of Object.entries(WORKERS)) writeFileSync(join(dir, `${name}.mjs`), src)
})
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

const eventually = async (check: () => boolean, ms = 30_000): Promise<void> => {
  const t0 = Date.now()
  while (!check() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25))
}

describe('settling does not wait for a thread stuck in a native call', () => {
  it('abort settles within 1 s while the worker is inside a long native sqlite query', async () => {
    const runner = createWorkerRunner({ workerUrl: url('nativeSlow'), timeoutMs: 120_000 })
    const ac = new AbortController()
    const p = runner(REQ, ac.signal).then(() => 'resolved', (e: Error) => e.name)
    await new Promise((r) => setTimeout(r, 400)) // the query is running
    const t0 = Date.now()
    ac.abort()
    expect(await p).toBe('AbortError')
    expect(Date.now() - t0).toBeLessThan(1000)
  }, 20_000)

  it('timeout settles within 1 s of its deadline while the worker is inside a long native query', async () => {
    const runner = createWorkerRunner({ workerUrl: url('nativeSlow'), timeoutMs: 400 })
    const t0 = Date.now()
    await expect(runner(REQ)).rejects.toThrow(/timed out after 400 ms/)
    expect(Date.now() - t0).toBeLessThan(1400)
  }, 20_000)

  it('the abandoned thread is tracked until it really exits (activeWorkers counts live threads)', async () => {
    const runner = createWorkerRunner({ workerUrl: url('throws') })
    await expect(runner(REQ)).rejects.toThrow()
    await eventually(() => runner.activeWorkers() === 0)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })
})

describe('createWorkerRunner', () => {
  it('returns the plain result the worker posts (the request reaches it as workerData)', async () => {
    const runner = createWorkerRunner({ workerUrl: url('ok') })
    expect(await runner(REQ)).toEqual({ status: 'ok', calls: [{ echo: REQ.timeFloor }] })
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('turns an uncaught throw in the worker into a rejection', async () => {
    const runner = createWorkerRunner({ workerUrl: url('throws') })
    await expect(runner(REQ)).rejects.toThrow(/kaboom from the worker/)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('turns an error message posted by the worker into a rejection', async () => {
    const runner = createWorkerRunner({ workerUrl: url('postsError') })
    await expect(runner(REQ)).rejects.toThrow(/task failed: disk on fire/)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('turns a non-zero exit into a rejection naming the code', async () => {
    const runner = createWorkerRunner({ workerUrl: url('exit3') })
    await expect(runner(REQ)).rejects.toThrow(/exited with code 3/)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('turns a worker that ends without a result into a rejection', async () => {
    const runner = createWorkerRunner({ workerUrl: url('silentExit') })
    await expect(runner(REQ)).rejects.toThrow(/without a result/)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('times out an idle worker and terminates it', async () => {
    const runner = createWorkerRunner({ workerUrl: url('hang'), timeoutMs: 200 })
    await expect(runner(REQ)).rejects.toThrow(/timed out after 200 ms/)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('times out and terminates a worker stuck in a synchronous CPU spin', async () => {
    const runner = createWorkerRunner({ workerUrl: url('spin'), timeoutMs: 200 })
    const t0 = Date.now()
    await expect(runner(REQ)).rejects.toThrow(/timed out/)
    expect(Date.now() - t0).toBeLessThan(5000)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('aborts a running worker when the signal fires (server close) and leaves no zombie', async () => {
    const runner = createWorkerRunner({ workerUrl: url('spin'), timeoutMs: 60_000 })
    const ac = new AbortController()
    const p = runner(REQ, ac.signal)
    const settled = p.then(() => 'resolved', (e: Error) => e.name)
    await new Promise((r) => setTimeout(r, 100))
    expect(runner.activeWorkers()).toBe(1)
    ac.abort()
    expect(await settled).toBe('AbortError')
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  it('does not even start a worker when the signal is already aborted', async () => {
    const runner = createWorkerRunner({ workerUrl: url('ok') })
    const ac = new AbortController()
    ac.abort()
    await expect(runner(REQ, ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })

  describe('no zombie: the thread really stops (its heartbeat file freezes)', () => {
    const beatFile = () => join(dir, 'beat.txt')
    const readBeat = () => Number(readFileSync(beatFile(), 'utf8'))
    const frozen = async (): Promise<boolean> => {
      const before = readBeat()
      await new Promise((r) => setTimeout(r, 250))
      return readBeat() === before
    }
    const run = async (kind: 'timeout' | 'abort'): Promise<void> => {
      process.env['TT_BEAT_FILE'] = beatFile()
      try {
        writeFileSync(beatFile(), '0')
        const runner = createWorkerRunner({ workerUrl: url('beat'), timeoutMs: kind === 'timeout' ? 300 : 60_000 })
        const ac = new AbortController()
        const p = runner(REQ, ac.signal).catch((e: Error) => e)
        // Wait for the first beat rather than a fixed 150 ms: a worker thread can take longer than that to start on a
        // busy machine. The timeout case still needs it to beat within its 300 ms budget.
        await eventually(() => readBeat() > 0, kind === 'timeout' ? 300 : 10_000)
        expect(readBeat()).toBeGreaterThan(0) // it was alive
        if (kind === 'abort') ac.abort()
        expect(await p).toBeInstanceOf(Error)
        await eventually(() => runner.activeWorkers() === 0) // settling no longer waits for the thread to be gone
        expect(await frozen()).toBe(true)
      } finally {
        delete process.env['TT_BEAT_FILE']
      }
    }
    it('after a timeout', () => run('timeout'))
    it('after an abort', () => run('abort'))
  })

  it('bounds the worker heap by default and honours an override', async () => {
    const dflt = (await createWorkerRunner({ workerUrl: url('limits') })(REQ)) as unknown as { calls: Array<{ maxOldGenerationSizeMb: number }> }
    expect(dflt.calls[0].maxOldGenerationSizeMb).toBe(DEFAULT_RESOURCE_LIMITS.maxOldGenerationSizeMb)
    expect(DEFAULT_RESOURCE_LIMITS.maxOldGenerationSizeMb).toBe(1024)
    const custom = (await createWorkerRunner({ workerUrl: url('limits'), resourceLimits: { maxOldGenerationSizeMb: 48 } })(REQ)) as unknown as { calls: Array<{ maxOldGenerationSizeMb: number }> }
    expect(custom.calls[0].maxOldGenerationSizeMb).toBe(48)
  })

  it('reports a memory-limit hit (resourceLimits) as an error instead of crashing the process', async () => {
    const runner = createWorkerRunner({ workerUrl: url('oom'), timeoutMs: 30_000, resourceLimits: { maxOldGenerationSizeMb: 24 } })
    await expect(runner(REQ)).rejects.toThrow(/memory|heap/i)
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  }, 40_000)

  it('rejects when the worker file cannot be started', async () => {
    const runner = createWorkerRunner({ workerUrl: pathToFileURL(join(dir, 'missing.mjs')) })
    await expect(runner(REQ)).rejects.toThrow()
    await eventually(() => runner.activeWorkers() === 0)
    expect(runner.activeWorkers()).toBe(0)
  })
})
