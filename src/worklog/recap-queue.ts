// Recap run queue (FR-010). GET requests can start model runs that spend the user's
// subscription quota, so the limits live here and are not optional: one run at a
// time, one run per key (a repeated request for a queued or running key starts
// nothing), and at most MAX_RUNS_PER_HOUR runs per server process in any rolling
// hour. A capacity slot is reserved when a job is queued, so a refused request is
// told so immediately instead of waiting for a run that will never start.

export const MAX_RUNS_PER_HOUR = 20
const HOUR_MS = 3_600_000

export type EnqueueResult = 'queued' | 'inflight' | 'capped' | 'closed'

export interface RecapQueue {
  enqueue(key: string, run: (signal: AbortSignal) => Promise<void>): EnqueueResult
  /** True while the key is queued or running. */
  has(key: string): boolean
  /** Resolves when nothing is queued or running; never rejects. */
  idle(): Promise<void>
  /** Drops queued jobs, aborts the running one and refuses new work. */
  close(): void
}

interface Job { key: string; run: (signal: AbortSignal) => Promise<void> }

export function createRecapQueue(opts: { now: () => number; maxPerHour?: number }): RecapQueue {
  const max = opts.maxPerHour ?? MAX_RUNS_PER_HOUR
  const waiting: Job[] = []
  const keys = new Set<string>()
  const reserved: number[] = []
  const idleWaiters: Array<() => void> = []
  const abort = new AbortController()
  let running: Job | null = null
  let closed = false
  let scheduled = false

  const settleIdle = (): void => {
    if (running === null && waiting.length === 0) for (const r of idleWaiters.splice(0)) r()
  }

  function pump(): void {
    scheduled = false
    if (running !== null || closed) return settleIdle()
    const job = waiting.shift()
    if (!job) return settleIdle()
    running = job
    // The job's own errors are its business (it records a failure); the queue only keeps moving.
    void job.run(abort.signal).catch(() => undefined).finally(() => {
      running = null
      keys.delete(job.key)
      schedule()
    })
  }

  // Never start a run inside the call that queued it: the request that triggered it must not wait on any of it.
  function schedule(): void {
    if (scheduled) return
    scheduled = true
    setImmediate(pump)
  }

  return {
    enqueue(key, run) {
      if (closed) return 'closed'
      if (keys.has(key)) return 'inflight'
      const now = opts.now()
      while (reserved.length > 0 && now - reserved[0]! >= HOUR_MS) reserved.shift()
      if (reserved.length >= max) return 'capped'
      reserved.push(now)
      keys.add(key)
      waiting.push({ key, run })
      schedule()
      return 'queued'
    },
    has: (key) => keys.has(key),
    idle: () => (running === null && waiting.length === 0 && !scheduled ? Promise.resolve() : new Promise<void>((resolve) => { idleWaiters.push(resolve) })),
    close() {
      closed = true
      waiting.length = 0
      keys.clear()
      abort.abort()
      if (running === null) settleIdle()
    },
  }
}
