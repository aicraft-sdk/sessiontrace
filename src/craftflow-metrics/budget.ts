// Limits of one collection: directories visited, wall-clock time, workflow-file bytes read, and an abort signal.
// The first limit hit is the reported reason. Hitting the directory budget only stops the walk (what was found is
// still read); time, bytes and abort stop everything. The collector yields to the event loop every so often, so a
// huge tree cannot starve the rest of `serve`.
import type { TruncationReason } from './types.js'

export const DEFAULT_MAX_DIRS = 20_000
export const DEFAULT_MAX_MS = 60_000
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024
const YIELD_EVERY_DIRS = 64

export const yieldNow = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export interface BudgetLimits {
  maxDirs: number
  maxMs: number
  maxBytes: number
  now: () => number
  signal?: AbortSignal | undefined
}

export class Budget {
  dirs = 0
  bytes = 0
  reason: TruncationReason | null = null
  private readonly started: number
  private dirsOut = false
  private blocked = false // time, bytes or abort: nothing more may be read either

  constructor(private readonly limits: BudgetLimits) {
    this.started = limits.now()
  }

  private trip(reason: TruncationReason, readsToo: boolean): void {
    this.reason ??= reason
    if (readsToo) this.blocked = true
  }

  private checkClock(): void {
    if (this.limits.signal?.aborted) this.trip('aborted', true)
    else if (this.limits.now() - this.started > this.limits.maxMs) this.trip('time', true)
  }

  /** May the walk visit another directory? Counts it when yes. */
  async tickDir(): Promise<boolean> {
    this.checkClock()
    if (this.blocked || this.dirsOut) return false
    if (this.dirs >= this.limits.maxDirs) {
      this.dirsOut = true
      this.trip('directories', false)
      return false
    }
    this.dirs += 1
    if (this.dirs % YIELD_EVERY_DIRS === 0) await yieldNow()
    return true
  }

  /** May another file be read? */
  canRead(): boolean {
    this.checkClock()
    return !this.blocked
  }

  remainingBytes(): number {
    return this.limits.maxBytes - this.bytes
  }

  addBytes(n: number): void {
    this.bytes += n
  }

  /** A file did not fit the remaining byte budget: stop reading altogether. */
  bytesExhausted(): void {
    this.trip('bytes', true)
  }
}
