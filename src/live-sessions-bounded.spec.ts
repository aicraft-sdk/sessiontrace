import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, utimesSync, chmodSync, truncateSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildTopSnapshot, createLivenessReader, type LiveSessionRow } from './live-sessions.js'
import { readEvents } from './timeline/store.js'
import type { TimelineEvent } from './timeline/types.js'
import type { ProjectSummary } from './types.js'

const NOW = Date.parse('2026-05-10T12:00:00Z')
const MIN = 60_000
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'tt-live-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const ev = (sid: string, msAgo: number, hookType: TimelineEvent['hookType'] = 'PostToolUse'): TimelineEvent =>
  ({ ts: iso(msAgo), sessionId: sid, projectId: 'p', cwd: '/p', hookType })
function putLive(name: string, events: TimelineEvent[], mtimeMsAgo = 0): string {
  const f = join(root, name)
  writeFileSync(f, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const t = (NOW - mtimeMsAgo) / 1000
  utimesSync(f, t, t)
  return f
}

// The retired inline loop of buildTopSnapshot, kept as the oracle.
async function oldLiveness(): Promise<Map<string, { lastTsMs: number; hasStop: boolean }>> {
  const liveness = new Map<string, { lastTsMs: number; hasStop: boolean }>()
  for (const e of await readEvents(root)) {
    const id = e.sessionId
    if (!id) continue
    const tsMs = Date.parse(e.ts)
    const existing = liveness.get(id)
    if (!existing) liveness.set(id, { lastTsMs: Number.isNaN(tsMs) ? 0 : tsMs, hasStop: e.hookType === 'Stop' })
    else {
      if (!Number.isNaN(tsMs) && tsMs > existing.lastTsMs) existing.lastTsMs = tsMs
      if (e.hookType === 'Stop') existing.hasStop = true
    }
  }
  return liveness
}

describe('createLivenessReader', () => {
  it('equals the retired readEvents-based liveness map on a multi-file fixture', async () => {
    putLive('p__a.jsonl', [ev('a', 5 * MIN, 'SessionStart'), ev('a', 1 * MIN)])
    putLive('p__b.jsonl', [ev('b', 20 * MIN), ev('b', 15 * MIN, 'Stop'), ev('b', 16 * MIN)])
    putLive('p__c.jsonl', [ev('c', 2 * 3600_000)])
    const reader = createLivenessReader(() => root)
    expect(await reader.read(NOW - 24 * 3600_000)).toEqual(await oldLiveness())
  })

  it('never retains events: a 20k-event file is streamed into one entry per session', async () => {
    const many = Array.from({ length: 20_000 }, (_, i) => ev('big', 30 * MIN - i))
    putLive('p__big.jsonl', many)
    putLive('p__small.jsonl', [ev('small', MIN)])
    const reader = createLivenessReader(() => root)
    const got = await reader.read(NOW - 24 * 3600_000)
    expect(reader.stats.eventsSeen).toBe(20_001)
    expect(got.size).toBe(2)
    expect(reader.stats.peakRetained).toBe(2) // sessions held, never events
  })

  it('skips files whose mtime predates the window and re-reads only changed files on a warm call', async () => {
    putLive('p__old.jsonl', [ev('old', 3 * 24 * 3600_000)], 3 * 24 * 3600_000)
    const hot = putLive('p__hot.jsonl', [ev('hot', MIN)])
    putLive('p__cool.jsonl', [ev('cool', 2 * MIN)])
    const reader = createLivenessReader(() => root)
    const since = NOW - 24 * 3600_000
    const first = await reader.read(since)
    expect([...first.keys()].sort()).toEqual(['cool', 'hot'])
    expect(reader.stats.filesRead).toBe(2)
    await reader.read(since)
    expect(reader.stats.filesRead).toBe(2) // warm: nothing re-read
    appendFileSync(hot, JSON.stringify(ev('hot', 0, 'Stop')) + '\n')
    const again = await reader.read(since)
    expect(reader.stats.filesRead).toBe(3) // only the appended file
    expect(again.get('hot')).toEqual({ lastTsMs: NOW, hasStop: true })
  })
})

describe('createLivenessReader: failed reads are not cached', () => {
  const since = NOW - 24 * 3600_000
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0

  it.skipIf(asRoot)('flags an unreadable file, then picks it up once readable (chmod does not change the stat signature)', async () => {
    const f = putLive('p__a.jsonl', [ev('a', MIN)])
    putLive('p__b.jsonl', [ev('b', 2 * MIN)])
    chmodSync(f, 0o000)
    const reader = createLivenessReader(() => root)
    try {
      const first = await reader.read(since)
      expect([...first.keys()]).toEqual(['b'])
      expect(reader.partial).toEqual({ unreadable: 1, oversize: 0 })
      chmodSync(f, 0o644)
      const second = await reader.read(since)
      expect([...second.keys()].sort()).toEqual(['a', 'b'])
      expect(reader.partial).toEqual({ unreadable: 0, oversize: 0 })
    } finally { chmodSync(f, 0o644) }
  })

  it.skipIf(asRoot)('retains the previous liveness of a file that turns unreadable after a good read', async () => {
    const f = putLive('p__a.jsonl', [ev('a', MIN)])
    const reader = createLivenessReader(() => root)
    await reader.read(since)
    appendFileSync(f, JSON.stringify(ev('a', 0, 'Stop')) + '\n') // sig changes, re-read needed
    chmodSync(f, 0o000)
    try {
      const got = await reader.read(since)
      expect(got.get('a')).toEqual({ lastTsMs: NOW - MIN, hasStop: false }) // old entry kept
      expect(reader.partial.unreadable).toBe(1)
    } finally { chmodSync(f, 0o644) }
    const healed = await reader.read(since)
    expect(healed.get('a')).toEqual({ lastTsMs: NOW, hasStop: true })
    expect(reader.partial.unreadable).toBe(0)
  })

  it('flags an oversize file as skipped and remembers it without re-reading', async () => {
    const f = putLive('p__big.jsonl', [ev('big', MIN)])
    truncateSync(f, 129 * 1024 * 1024)
    const t = NOW / 1000
    utimesSync(f, t, t)
    putLive('p__ok.jsonl', [ev('ok', MIN)])
    const reader = createLivenessReader(() => root)
    const first = await reader.read(since)
    expect([...first.keys()]).toEqual(['ok'])
    expect(reader.partial).toEqual({ unreadable: 0, oversize: 1 })
    await reader.read(since)
    expect(reader.partial).toEqual({ unreadable: 0, oversize: 1 }) // still flagged from memory
    expect(reader.stats.filesRead).toBe(1) // only ok.jsonl was ever streamed to completion
  })

  it('drops the entry silently when the file vanishes between listing and read', async () => {
    const f = putLive('p__a.jsonl', [ev('a', MIN)])
    const reader = createLivenessReader(() => root)
    await reader.read(since)
    rmSync(f)
    const got = await reader.read(since)
    expect(got.size).toBe(0)
    expect(reader.partial).toEqual({ unreadable: 0, oversize: 0 })
  })

  it.skipIf(asRoot)('buildTopSnapshot reports partial liveness through onPartial and stays quiet when complete', async () => {
    const f = putLive('p__a.jsonl', [ev('a', MIN)])
    const seen: Array<{ unreadable: number; oversize: number }> = []
    const deps = { now: NOW, timelineRoot: root, parse: async () => [], context: async () => ({ views: [] }), onPartial: (p: { unreadable: number; oversize: number }) => { seen.push(p) } }
    chmodSync(f, 0o000)
    try { await buildTopSnapshot('all', deps) } finally { chmodSync(f, 0o644) }
    expect(seen).toEqual([{ unreadable: 1, oversize: 0 }])
    seen.length = 0
    await buildTopSnapshot('all', { ...deps, timelineRoot: root })
    expect(seen).toEqual([])
  })
})

const proj = (sid: string, lastMsAgo: number, cost = 1): ProjectSummary => ({
  project: 'proj', projectPath: `/work/${sid}`,
  sessions: [{
    sessionId: sid, project: 'proj', firstTimestamp: iso(lastMsAgo), lastTimestamp: iso(lastMsAgo),
    totalCostUSD: cost, totalInputTokens: 10, totalOutputTokens: 5, turns: [],
    modelBreakdown: { 'claude-sonnet-4-5': { calls: 1, costUSD: cost, tokens: {} } },
  }],
} as unknown as ProjectSummary)

describe('buildTopSnapshot (bounded)', () => {
  it('keeps live ordering, stopped/idle rows, cost-only live sessions and drops rows without a project', async () => {
    putLive('p__a.jsonl', [ev('a', MIN)])                              // live, has cost
    putLive('p__b.jsonl', [ev('b', 3 * MIN), ev('b', 2 * MIN, 'Stop')]) // recent stop -> stopped
    putLive('p__c.jsonl', [ev('c', 40 * MIN)])                         // idle
    putLive('p__d.jsonl', [ev('d', MIN)])                              // live but no cost data -> no cwd -> dropped
    const rows: LiveSessionRow[] = await buildTopSnapshot('all', {
      now: NOW, timelineRoot: root,
      parse: async () => [proj('a', MIN), proj('b', 2 * MIN), proj('c', 40 * MIN), proj('e', 3 * MIN)],
      context: async () => ({ views: [] }),
    })
    expect(rows.map((r) => [r.sessionId, r.status, r.cwd])).toEqual([
      ['a', 'live', '/work/a'],
      ['e', 'live', '/work/e'], // no hook data, recent cost -> live
      ['c', 'idle', '/work/c'],
      ['b', 'stopped', '/work/b'],
    ])
    expect(rows[0]).toMatchObject({ modelName: 'Sonnet 4.5', totalCostUsd: 1, inputTokens: 10, outputTokens: 5, contextPct: null })
  })

  it('does not read the old live store: files older than 24 h on disk are never opened', async () => {
    putLive('p__ancient.jsonl', Array.from({ length: 1000 }, (_, i) => ev('ancient', 5 * 24 * 3600_000 + i)), 5 * 24 * 3600_000)
    putLive('p__a.jsonl', [ev('a', MIN)])
    const reader = createLivenessReader(() => root)
    await buildTopSnapshot('all', { now: NOW, liveness: reader, parse: async () => [proj('a', MIN)], context: async () => ({ views: [] }) })
    expect(reader.stats.filesRead).toBe(1)
    expect(reader.stats.eventsSeen).toBe(1)
  })
})
