// Single flight for Cursor tasks. Two callers asking for the same key share one run; runs of different keys
// are queued so at most one parse (one worker thread, one reader of the 17 GB file) is in flight; a
// shutdown aborts the running one and rejects the queued ones without starting them.

const inflight = new Map<string, Promise<unknown>>()
let tail: Promise<unknown> = Promise.resolve()
let controller = new AbortController()
// Shutdown is permanent for everything requested or queued before it: `closed` stops new runs, and every run
// remembers the epoch it was requested in, so a queued run cannot wake up after a shutdown even if the flight was
// reopened for a new server (tests, or an embedding process).
let closed = false
let epoch = 0
// Callers that joined a run already in flight. Never read by production code; specs poll it to know a joiner has arrived.
let joins = 0

function abortError(): Error {
  return Object.assign(new Error('Cursor parse aborted'), { name: 'AbortError' })
}

/** Called when the server closes: aborts the running task (the worker is terminated) and kills the queue for good. */
export function shutdownCursorParsing(): void {
  closed = true
  epoch++
  controller.abort()
}

/** A new server starts in this process: Cursor parsing may run again (runs queued before the shutdown stay dead). */
export function reopenCursorParsing(): void {
  closed = false
  controller = new AbortController()
}

/** Test seam: how many callers joined a run that was already in flight. */
export const cursorFlightJoinsForTesting = (): number => joins
export const isCursorParsingClosed = (): boolean => closed
/** Changes at every shutdown: a job compares it with the value it captured when it was queued. */
export const cursorParsingEpoch = (): number => epoch

export interface FlightOptions {
  /** Queue behind other serialized runs (default). Cheap O(1) tasks (diagnostics) pass false. */
  serialize?: boolean
}

export function runCursorFlight<T>(
  key: string,
  fn: (signal: AbortSignal) => Promise<T>,
  opts: FlightOptions = {},
): Promise<T> {
  if (closed) return Promise.reject(abortError())
  const existing = inflight.get(key)
  if (existing) {
    joins++
    return existing as Promise<T>
  }

  const signal = controller.signal
  const myEpoch = epoch
  const serialize = opts.serialize ?? true
  const start = (): Promise<T> => (signal.aborted || closed || myEpoch !== epoch ? Promise.reject(abortError()) : fn(signal))
  const run: Promise<T> = serialize ? tail.then(start, start) : start()
  if (serialize) tail = run.then(() => undefined, () => undefined)

  inflight.set(key, run)
  const forget = (): void => {
    if (inflight.get(key) === run) inflight.delete(key)
  }
  run.then(forget, forget)
  return run
}
