import type { SourceCollector } from './service-sources.js'

// The change stamp as this process has seen it. A directory listing taken before a stamp was first observed may predate the
// change that moved it, so everything derived from the sources under that stamp (the memo, the day view) must come from a
// listing taken at or after `since`.

export interface StampObservation {
  stamp: string
  /** When this stamp was first observed by this process (epoch ms of the injected clock, read after the status call). */
  since: number
}

export interface StampObserver {
  /** Reads the stamp (stat calls) and records it. */
  observe(): Promise<StampObservation>
  /** Records a stamp somebody else just read (the status endpoint), without another stat pass. */
  record(stamp: string): StampObservation
  /** The latest recorded stamp; since is -Infinity before the first one (no freshness constraint is known). */
  last(): StampObservation
}

export function createStampObserver(sources: Pick<SourceCollector, 'status'>, now: () => number): StampObserver {
  let current: StampObservation = { stamp: '', since: Number.NEGATIVE_INFINITY }
  const record = (stamp: string): StampObservation => {
    if (stamp !== current.stamp) current = { stamp, since: now() }
    return current
  }
  return { observe: async () => record((await sources.status()).stamp), record, last: () => current }
}
