import { Worker, type ResourceLimits } from 'node:worker_threads'
import type { CursorRunner, CursorTaskRequest, CursorTaskResult } from './cursor-runner.js'
import { defaultWorkerUrl } from './cursor-worker-locate.js'

// Runs one Cursor task in a worker thread. node:sqlite is synchronous, so on the real 17 GB database the
// parse would block the `serve` event loop for minutes if it ran on the main thread. Every failure mode of
// the worker (throw, non-zero exit, silence, timeout, out-of-memory, abort) becomes a rejection, i.e. a
// provider error. The returned promise settles AT ONCE (it does not wait for the thread): worker.terminate()
// cannot interrupt a native sqlite call, so it is asked in the background and the thread is tracked in
// liveWorkers until it really exits (waitForCursorWorkers). Workers are unref'd; the pending-run timer keeps
// the process alive while a run is awaited.

export const DEFAULT_TIMEOUT_MS = 10 * 60_000
/**
 * V8 heap limits of the worker thread only (old space 1024 MB, young 64 MB): a runaway JS allocation ends the
 * worker with an out-of-memory error instead of the whole process. They do not bound native sqlite memory or the
 * process RSS; a normal parse stays around 90-100 MB of RSS because it reads in byte-budgeted batches.
 */
export const DEFAULT_RESOURCE_LIMITS: ResourceLimits = { maxOldGenerationSizeMb: 1024, maxYoungGenerationSizeMb: 64 }

export interface WorkerRunnerOptions {
  /** Worker script (default: cursor-worker.js next to the running bundle). */
  workerUrl?: URL
  timeoutMs?: number
  resourceLimits?: ResourceLimits
}

export interface WorkerRunner extends CursorRunner {
  activeWorkers(): number
}

type WorkerMessage = { type: 'result'; result: CursorTaskResult } | { type: 'error'; message: string }

function abortError(): Error {
  return Object.assign(new Error('Cursor parse aborted'), { name: 'AbortError' })
}

// Every worker thread that has not exited yet, across all runners. A thread inside a native node:sqlite call
// cannot be interrupted by terminate(), so the process may have to leave without it (see waitForCursorWorkers).
const liveWorkers = new Set<Worker>()

/**
 * Resolves true when every worker thread has exited, false when some is still alive after `ms`. serve calls it
 * on shutdown: process.exit() would otherwise wait for a thread stuck in a long native query (measured: tens
 * of seconds) and the caller kills the process instead.
 */
export function waitForCursorWorkers(ms: number): Promise<boolean> {
  if (liveWorkers.size === 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { clearInterval(poll); resolve(liveWorkers.size === 0) }, ms)
    const poll = setInterval(() => {
      if (liveWorkers.size === 0) { clearTimeout(timer); clearInterval(poll); resolve(true) }
    }, 10)
  })
}

export function createWorkerRunner(opts: WorkerRunnerOptions = {}): WorkerRunner {
  const active = new Set<Worker>()
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const run = async (req: CursorTaskRequest, signal?: AbortSignal): Promise<CursorTaskResult> => {
    if (signal?.aborted) throw abortError()
    const url = opts.workerUrl ?? (await defaultWorkerUrl())
    if (signal?.aborted) throw abortError()

    return new Promise<CursorTaskResult>((resolve, reject) => {
      let worker: Worker
      try {
        worker = new Worker(url, { workerData: req, resourceLimits: opts.resourceLimits ?? DEFAULT_RESOURCE_LIMITS })
      } catch (err) {
        reject(err)
        return
      }
      active.add(worker)
      liveWorkers.add(worker)
      // Never keeps the process alive by itself: the pending-run timer below does while a run is awaited.
      worker.unref()
      worker.once('exit', () => { active.delete(worker); liveWorkers.delete(worker) })
      let done = false
      const finish = (settle: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        // Settle at once: terminate() cannot interrupt a native sqlite call, so waiting for the thread could
        // take as long as the query. It is asked to stop in the background and tracked until it exits.
        void worker.terminate().then(() => undefined, () => undefined)
        settle()
      }
      const onAbort = (): void => finish(() => reject(abortError()))
      const timer = setTimeout(
        () => finish(() => reject(new Error(`Cursor parse timed out after ${timeoutMs} ms`))),
        timeoutMs,
      )
      signal?.addEventListener('abort', onAbort, { once: true })

      worker.on('message', (msg: WorkerMessage) => {
        if (msg.type === 'result') finish(() => resolve(msg.result))
        else finish(() => reject(new Error(msg.message)))
      })
      worker.on('error', (err) => finish(() => reject(err)))
      worker.on('exit', (code) => {
        finish(() => reject(new Error(
          code !== 0 ? `Cursor worker exited with code ${code}` : 'Cursor worker ended without a result',
        )))
      })
    })
  }

  return Object.assign(run, { activeWorkers: () => active.size })
}

let testRunner: CursorRunner | null = null
let shared: WorkerRunner | null = null

/** The runner the provider uses unless a caller injects one: a worker thread per task. */
export const defaultCursorRunner: CursorRunner = (req, signal) => {
  shared ??= createWorkerRunner()
  return (testRunner ?? shared)(req, signal)
}

/** Test seam: replaces the default runner process-wide (null restores the worker thread). */
export function setCursorRunnerForTesting(runner: CursorRunner | null): void {
  testRunner = runner
}
