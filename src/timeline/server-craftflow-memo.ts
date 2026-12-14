// The memo of the Craftflow route. A full walk of a user's projects tree is the expensive part, so:
//  - SINGLE FLIGHT: while a collection is running every request shares it, whatever the TTL says;
//  - the age of a result starts when its collection COMPLETES;
//  - a result younger than the TTL (60 s, as long as the browser's poll) is served as is; an older one up to the hard
//    max age is served at once while ONE background refresh runs (stale-while-revalidate), so an open tab never makes
//    a request wait for a walk; beyond the hard max age the request waits for a fresh walk;
//  - a failed or timed-out collection is never remembered (the last good result, if any, keeps being served);
//  - a collection that runs past the timeout is rejected and its AbortSignal fires, so the walk stops.
import type { CollectResult } from '../craftflow-metrics/types.js'
import type { ResolvedRoots } from '../craftflow-metrics/roots.js'

export const DEFAULT_TTL_MS = 60_000
export const DEFAULT_HARD_MAX_AGE_MS = 300_000
export const DEFAULT_TIMEOUT_MS = 120_000

export interface Collected {
  resolved: ResolvedRoots
  result: CollectResult
}

export interface MemoDeps {
  /** Everything that decides the result besides time: the env values and the config section (JSON-comparable). A change starts a fresh slot, so no stale answer crosses it. */
  keyInput: unknown
  now: () => number
  ttlMs?: number
  hardMaxAgeMs?: number
  timeoutMs?: number
}

interface Slot {
  key: string
  value?: Collected
  /** When `value` was completed (deps.now at completion). */
  at: number
  inflight?: Promise<Collected>
}

let slot: Slot | null = null

const LOG_EVERY_MS = 60_000
let lastBackgroundLogAt = Number.NEGATIVE_INFINITY

/** Test-only: forget the memo and the log rate limit. */
export function resetCraftflowMemoForTest(): void {
  slot = null
  lastBackgroundLogAt = Number.NEGATIVE_INFINITY
}

/** A background refresh has no caller to hand its failure to: log it to stderr, at most once a minute (same detail as the 500 path). */
function logBackgroundFailure(deps: MemoDeps, err: unknown): void {
  const at = deps.now()
  if (at - lastBackgroundLogAt < LOG_EVERY_MS) return
  lastBackgroundLogAt = at
  console.error('[craftflow] background refresh failed:', err)
}

function start(s: Slot, deps: MemoDeps, run: (signal: AbortSignal) => Promise<Collected>, background: boolean): Promise<Collected> {
  const ac = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      ac.abort()
      reject(new Error('craftflow collection timed out'))
    }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    timer.unref?.()
  })
  const p: Promise<Collected> = Promise.race([run(ac.signal), timeout]).then(
    (value) => {
      clearTimeout(timer)
      s.value = value
      s.at = deps.now()
      if (s.inflight === p) delete s.inflight
      return value
    },
    (err: unknown) => {
      clearTimeout(timer)
      if (s.inflight === p) delete s.inflight
      // Nothing good to fall back on: forget the slot so the next request starts clean.
      if (slot === s && s.value === undefined) slot = null
      throw err
    },
  )
  s.inflight = p
  // A foreground caller awaits p and handles the failure; a background refresh has nobody, so it is logged.
  p.catch((err: unknown) => {
    if (background) logBackgroundFailure(deps, err)
  })
  return p
}

/** The collection for the current environment, per the rules above. `run` does one full resolve-and-collect. */
export function collectMemoized(deps: MemoDeps, run: (signal: AbortSignal) => Promise<Collected>): Promise<Collected> {
  const key = JSON.stringify(deps.keyInput ?? null)
  if (!slot || slot.key !== key) slot = { key, at: 0 }
  const s = slot
  const age = deps.now() - s.at
  const fresh = s.value !== undefined && age < (deps.ttlMs ?? DEFAULT_TTL_MS)
  const usableStale = s.value !== undefined && age < (deps.hardMaxAgeMs ?? DEFAULT_HARD_MAX_AGE_MS)
  if (fresh) return Promise.resolve(s.value as Collected)
  if (s.inflight) return usableStale ? Promise.resolve(s.value as Collected) : s.inflight
  if (usableStale) {
    void start(s, deps, run, true)
    return Promise.resolve(s.value as Collected)
  }
  return start(s, deps, run, false)
}
