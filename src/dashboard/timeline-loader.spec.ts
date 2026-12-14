import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  SessionScanner,
  TimelineTooLargeError,
  TimelineAbortedError,
  DEFAULT_TIMELINE_WINDOW_MS,
  type ScanMeta,
  type TimelineOptions,
  type TimelineQuery,
} from '../timeline/session-scan.js'
import type { TimelineEvent } from '../timeline/types.js'
import { loadDashboardTimeline, DASHBOARD_TIMELINE_WINDOW_MS, TIMELINE_LOADING_NOTICE, timelineFailureNotice } from './timeline-loader.js'

const NOW = Date.parse('2026-05-10T12:00:00Z')
const ev = (ts: string, sid = 's1'): TimelineEvent => ({ ts, sessionId: sid, projectId: 'p', cwd: '/p', hookType: 'PostToolUse', toolName: 'Read' })

type FakeScanner = { timeline(q?: TimelineQuery, o?: TimelineOptions): Promise<TimelineEvent[]> }

describe('loadDashboardTimeline', () => {
  it('asks the scanner for a bounded window ending now, never an unbounded read', async () => {
    const calls: Array<{ q: TimelineQuery | undefined; signal: AbortSignal | undefined }> = []
    const scanner: FakeScanner = {
      timeline: async (q, o) => { calls.push({ q, signal: o?.signal }); return [ev('2026-05-10T11:00:00Z')] },
    }
    const ac = new AbortController()
    const got = await loadDashboardTimeline({ scanner, now: () => NOW, signal: ac.signal })
    expect(DASHBOARD_TIMELINE_WINDOW_MS).toBe(DEFAULT_TIMELINE_WINDOW_MS)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.q).toEqual({ since: new Date(NOW - DASHBOARD_TIMELINE_WINDOW_MS).toISOString() })
    expect(calls[0]!.signal).toBe(ac.signal)
    expect(got).toEqual({ events: [ev('2026-05-10T11:00:00Z')], notice: null })
  })

  it('retains only windowed events from a real scanner (old history stays on disk)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tl-load-'))
    try {
      const liveDir = join(root, 'live')
      mkdirSync(liveDir)
      writeFileSync(join(liveDir, 'p__s1.jsonl'), [ev('2026-04-01T00:00:00Z'), ev('2026-05-10T11:00:00Z'), ev('2026-05-10T11:30:00Z')].map((e) => JSON.stringify(e)).join('\n') + '\n')
      const scanner = new SessionScanner({
        listLive: async function* (report) { void report; yield* (await import('../timeline/store.js')).listEventFiles(liveDir) },
        listFiles: async function* () { /* no transcripts */ },
      })
      const got = await loadDashboardTimeline({ scanner, now: () => NOW })
      expect(got.notice).toBeNull()
      expect(got.events.map((e) => e.ts)).toEqual(['2026-05-10T11:00:00Z', '2026-05-10T11:30:00Z'])
      expect(scanner.stats.peakRetained).toBeLessThanOrEqual(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('turns TimelineTooLargeError into a readable in-view notice instead of throwing', async () => {
    const scanner: FakeScanner = { timeline: async () => { throw new TimelineTooLargeError(128 * 1024 * 1024) } }
    const got = await loadDashboardTimeline({ scanner, now: () => NOW })
    expect(got.events).toEqual([])
    expect(got.notice).toContain('too large')
    expect(got.notice).toContain('128 MiB')
    expect(got.notice).toContain('24 h')
  })

  it('flags a partial scan in the notice but still returns the events it found', async () => {
    const scanner: FakeScanner = {
      timeline: async (_q, o) => { (o?.meta as ScanMeta).partial = true; return [ev('2026-05-10T11:00:00Z')] },
    }
    const got = await loadDashboardTimeline({ scanner, now: () => NOW })
    expect(got.events).toHaveLength(1)
    expect(got.notice).toMatch(/could not be read|incomplete/)
  })

  it('reports any other failure as a notice and rethrows an abort so the caller can drop it', async () => {
    const boom: FakeScanner = { timeline: async () => { throw new Error('disk on fire') } }
    const got = await loadDashboardTimeline({ scanner: boom, now: () => NOW })
    expect(got.events).toEqual([])
    expect(got.notice).toContain('disk on fire')
    const aborted: FakeScanner = { timeline: async () => { throw new TimelineAbortedError() } }
    await expect(loadDashboardTimeline({ scanner: aborted, now: () => NOW })).rejects.toBeInstanceOf(TimelineAbortedError)
  })

  it('explains an empty 24 h window instead of implying nothing was ever captured', async () => {
    const scanner: FakeScanner = { timeline: async () => [] }
    const got = await loadDashboardTimeline({ scanner, now: () => NOW })
    expect(got).toEqual({ events: [], notice: 'No timeline events in the last 24 h.' })
  })

  it('keeps the partial-read notice (not the empty-window one) when an empty list is incomplete', async () => {
    const scanner: FakeScanner = { timeline: async (_q, o) => { if (o?.meta) o.meta.partial = true; return [] } }
    const got = await loadDashboardTimeline({ scanner, now: () => NOW })
    expect(got.notice).toMatch(/could not be read|incomplete/)
  })

  it('exposes the loading notice and a failure notice that carries the error message', () => {
    expect(TIMELINE_LOADING_NOTICE).toBe('Loading timeline…')
    expect(timelineFailureNotice(new Error('boom'))).toBe('Timeline unavailable: boom')
    expect(timelineFailureNotice('plain')).toBe('Timeline unavailable: plain')
  })
})
