import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync, symlinkSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionScanner, type SessionSummary } from './session-scan.js'
import { synthesizeClaudeTimeline } from './synthesize.js'
import { readEvents } from './store.js'
import type { TimelineEvent } from './types.js'

let root: string
let liveDir: string
const saved = { cfg: process.env['CLAUDE_CONFIG_DIR'], live: process.env['TOKENTRACKER_TIMELINE_DIR'] }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ss-scan-'))
  liveDir = join(root, 'live')
  mkdirSync(liveDir)
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['TOKENTRACKER_TIMELINE_DIR'] = liveDir
})
afterEach(() => {
  for (const [k, v] of [['CLAUDE_CONFIG_DIR', saved.cfg], ['TOKENTRACKER_TIMELINE_DIR', saved.live]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  rmSync(root, { recursive: true, force: true })
})

const asst = (ts: string, sid: string, ids: string[], extra: object = {}) => ({
  type: 'assistant', timestamp: ts, sessionId: sid, uuid: `u-${ts}`,
  message: { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Read', input: { f: id } })) }, ...extra,
})
const res = (ts: string, sid: string, id: string, extra: object = {}) => ({
  type: 'user', timestamp: ts, sessionId: sid,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, ...extra,
})
const prompt = (ts: string, sid: string, text = 'hi') => ({ type: 'user', timestamp: ts, sessionId: sid, message: { role: 'user', content: text } })

function put(rel: string, lines: Array<object | string>): string {
  const file = join(root, 'claude', 'projects', rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')
  return file
}
function live(events: Array<Partial<TimelineEvent>>, name = 'p__s.jsonl', raw: string[] = []): void {
  writeFileSync(join(liveDir, name), [...raw, ...events.map((e) => JSON.stringify(e))].join('\n') + '\n')
}

// The retired implementation, kept here as the oracle the streaming summary must equal.
async function oldLoadTimeline(): Promise<TimelineEvent[]> {
  const [lv, synth] = await Promise.all([readEvents(), synthesizeClaudeTimeline()])
  const seen = new Set<string>()
  for (const e of lv) if (e.toolUseId) seen.add(`${e.hookType}:${e.toolUseId}`)
  const out = [...lv]
  for (const e of synth) {
    const key = e.toolUseId ? `${e.hookType}:${e.toolUseId}` : null
    if (key && seen.has(key)) continue
    out.push(e)
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts))
  return out
}
function oldSummarize(events: TimelineEvent[], now: Date): SessionSummary[] {
  const groups = new Map<string, TimelineEvent[]>()
  for (const e of events) {
    const key = e.sessionId || ''
    if (!key) continue
    const arr = groups.get(key)
    if (arr) arr.push(e); else groups.set(key, [e])
  }
  const out: SessionSummary[] = []
  for (const [sessionId, evts] of groups) {
    evts.sort((a, b) => a.ts.localeCompare(b.ts))
    const first = evts[0]!
    const last = evts[evts.length - 1]!
    const hasStop = evts.some((e) => e.hookType === 'Stop')
    const lastMs = Date.parse(last.ts)
    out.push({
      sessionId, projectId: first.projectId, cwd: first.cwd, firstTs: first.ts, lastTs: last.ts,
      eventCount: evts.length, lastHookType: last.hookType, hasStop,
      isLive: !Number.isNaN(lastMs) && now.getTime() - lastMs <= 10 * 60 * 1000 && !hasStop,
      hasLiveCapture: evts.some((e) => e.hookType === 'SessionStart' || e.hookType === 'Stop' || e.sessionId.startsWith('cursor-')),
    })
  }
  out.sort((a, b) => b.lastTs.localeCompare(a.lastTs))
  return out
}

const LIVE_BASE = { projectId: '-Users-a-proj1', cwd: '/Users/a/proj1' }

function buildFixture(): void {
  put('-Users-a-proj1/s1.jsonl', [
    prompt('2026-05-01T10:00:00Z', 's1'),
    asst('2026-05-01T10:00:01Z', 's1', ['tu-1', 'tu-2']),
    '{ this is not json',
    res('2026-05-01T10:00:02Z', 's1', 'tu-1'),
    res('2026-05-01T10:00:09Z', 's1', 'tu-2'),
  ])
  put('-Users-a-proj1/s2.jsonl', [prompt('2026-05-02T08:00:00Z', 's2'), asst('2026-05-02T08:00:05Z', 's2', ['tu-9'])])
  put('-Users-b-proj2/s3.jsonl', [asst('2026-05-03T09:00:00Z', 's3', ['tu-30']), { type: 'user', sessionId: 's3', message: { content: 'no ts' } }])
  // subagent of s1 (sidechain) sharing the exact last timestamp with a main-file event: tie order must match the old walk
  put('-Users-a-proj1/s1/subagents/agent-x.jsonl', [
    asst('2026-05-01T10:00:09Z', 's1', ['tu-sub1'], { isSidechain: true, agentId: 'x' }),
    res('2026-05-01T10:00:05Z', 's1', 'tu-sub1', { isSidechain: true, agentId: 'x' }),
  ])
  put('-Users-a-proj1/s1/subagents/nested/subagents/agent-y.jsonl', [asst('2026-05-01T10:00:03Z', 's1', ['tu-sub2'], { isSidechain: true, agentId: 'y' })])
  // symlinked transcript pointing at a real file elsewhere: must be refused
  const outside = join(root, 'outside.jsonl')
  writeFileSync(outside, JSON.stringify(prompt('2026-05-04T00:00:00Z', 'sym')) + '\n')
  symlinkSync(outside, join(root, 'claude', 'projects', '-Users-a-proj1', 'link.jsonl'))
  // live capture: duplicates of synthesized tool events (tu-1 pre/post), plus SessionStart/Stop and a live-only session
  live([
    { ts: '2026-05-01T09:59:59Z', sessionId: 's1', hookType: 'SessionStart', ...LIVE_BASE },
    { ts: '2026-05-01T10:00:01Z', sessionId: 's1', hookType: 'PreToolUse', toolUseId: 'tu-1', ...LIVE_BASE },
    { ts: '2026-05-01T10:00:02Z', sessionId: 's1', hookType: 'PostToolUse', toolUseId: 'tu-1', ...LIVE_BASE },
    { ts: '2026-05-01T10:01:00Z', sessionId: 's1', hookType: 'Stop', ...LIVE_BASE },
  ], 'a__s1.jsonl', ['{ torn live line'])
  // a second live file (own session, plus a tie with a transcript timestamp) and a refused symlinked live file
  live([
    { ts: '2026-05-06T10:00:00Z', sessionId: 'live1', projectId: '-Users-l', cwd: '/Users/l', hookType: 'SessionStart' },
    { ts: '2026-05-01T10:00:09Z', sessionId: 's1', hookType: 'UserPromptSubmit', ...LIVE_BASE },
  ], 'b__live1.jsonl')
  const liveOutside = join(root, 'live-outside.jsonl')
  writeFileSync(liveOutside, JSON.stringify({ ts: '2026-05-07T00:00:00Z', sessionId: 'livesym', projectId: 'x', cwd: '/x', hookType: 'SessionStart' }) + '\n')
  symlinkSync(liveOutside, join(liveDir, 'c__link.jsonl'))
}

describe('SessionScanner.summaries: parity with the retired load-everything path', () => {
  it('deep-equals summarizeSessions(loadTimeline()) on a multi-project fixture with subagents, a refused symlink, a malformed line and live duplicates', async () => {
    buildFixture()
    const now = new Date('2026-05-01T10:05:00Z')
    const expected = oldSummarize(await oldLoadTimeline(), now)
    expect(expected.map((s) => s.sessionId).sort()).toEqual(['live1', 's1', 's2', 's3']) // sanity: both symlinks refused
    const got = await new SessionScanner().summaries(now)
    expect(got).toEqual(expected)
  })

  it('stays equal after a live capture changes between calls (dedupe keys follow the live store)', async () => {
    buildFixture()
    const sc = new SessionScanner()
    await sc.summaries(new Date('2026-05-01T10:05:00Z'))
    live([
      { ts: '2026-05-01T10:00:09Z', sessionId: 's1', hookType: 'PostToolUse', toolUseId: 'tu-2', ...LIVE_BASE },
      { ts: '2026-05-01T10:00:09Z', sessionId: 's1', hookType: 'PreToolUse', toolUseId: 'tu-sub1', ...LIVE_BASE },
    ], 'a__s1.jsonl')
    const now = new Date('2026-05-01T10:05:00Z')
    expect(await sc.summaries(now)).toEqual(oldSummarize(await oldLoadTimeline(), now))
  })
})

describe('SessionScanner.summaries: Cursor cloud sessions', () => {
  // Cursor cloud agents never send sessionStart, and a running session has no stop yet.
  it('marks a Cursor session as live capture before its first stop', async () => {
    live([
      { ts: '2026-05-01T10:00:00Z', sessionId: 'cursor-c1', hookType: 'UserPromptSubmit', ...LIVE_BASE },
      { ts: '2026-05-01T10:00:05Z', sessionId: 'cursor-c1', hookType: 'PostToolUse', toolName: 'mcp__cursor__search', toolUseId: 'g-1', ...LIVE_BASE },
    ], 'a__cursor-c1.jsonl')
    const [s] = await new SessionScanner().summaries(new Date('2026-05-01T10:01:00Z'))
    expect(s).toMatchObject({ sessionId: 'cursor-c1', hasLiveCapture: true, hasStop: false, isLive: true, eventCount: 2 })
  })
})

describe('SessionScanner.timeline: parity with the retired load-everything path', () => {
  it('an unwindowed query equals the old merged, deduped, sorted list; a session query equals its filter', async () => {
    buildFixture()
    const old = await oldLoadTimeline()
    const sc = new SessionScanner()
    expect(await sc.timeline({})).toEqual(old)
    expect(await sc.timeline({ session: 's1' })).toEqual(old.filter((e) => e.sessionId === 's1'))
    expect(await sc.timeline({ session: 'live1' })).toEqual(old.filter((e) => e.sessionId === 'live1'))
    expect(await sc.timeline({ since: '2026-05-02T00:00:00Z', until: '2026-05-03T23:59:59Z' }))
      .toEqual(old.filter((e) => e.ts >= '2026-05-02T00:00:00Z' && e.ts <= '2026-05-03T23:59:59Z'))
  })
})

describe('SessionScanner cache', () => {
  it('re-reads zero unchanged files on the second call, and only a changed file after it grows or its mtime moves', async () => {
    buildFixture()
    const sc = new SessionScanner()
    await sc.summaries()
    const total = sc.stats.lastFilesRead
    expect(total).toBe(7) // s1, s2, s3, two subagent files and two live files; the symlinks are neither
    await sc.summaries()
    expect(sc.stats.lastFilesRead).toBe(0)
    expect(sc.stats.lastFilesCached).toBe(total)

    const s2 = join(root, 'claude', 'projects', '-Users-a-proj1', 's2.jsonl')
    appendFileSync(s2, JSON.stringify(asst('2026-05-02T09:00:00Z', 's2', ['tu-10'])) + '\n')
    const grown = await sc.summaries(new Date('2026-05-02T09:00:30Z'))
    expect(sc.stats.lastFilesRead).toBe(1)
    expect(grown.find((s) => s.sessionId === 's2')).toMatchObject({ eventCount: 3, lastTs: '2026-05-02T09:00:00Z' })

    utimesSync(s2, new Date('2030-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'))
    await sc.summaries()
    expect(sc.stats.lastFilesRead).toBe(1)
    await sc.summaries()
    expect(sc.stats.lastFilesRead).toBe(0)
  })

  it('forgets cache entries of deleted files', async () => {
    buildFixture()
    const sc = new SessionScanner()
    await sc.summaries()
    expect(sc.stats.cachedFiles).toBe(7)
    rmSync(join(root, 'claude', 'projects', '-Users-b-proj2'), { recursive: true })
    const after = await sc.summaries()
    expect(sc.stats.cachedFiles).toBe(6)
    expect(after.some((s) => s.sessionId === 's3')).toBe(false)
  })
})

describe('SessionScanner single flight', () => {
  it('two concurrent calls scan once', async () => {
    buildFixture()
    const sc = new SessionScanner()
    const [a, b] = await Promise.all([sc.summaries(), sc.summaries()])
    expect(sc.stats.scans).toBe(1)
    expect(sc.stats.filesRead).toBe(7)
    expect(a).toEqual(b)
  })
})

describe('SessionScanner bounded memory', () => {
  it('summarizes >=200k events without ever retaining them', async () => {
    const files = 8, linesPerFile = 5000, perLine = 5 // 8 * 5000 * 5 = 200k tool_use events
    for (let f = 0; f < files; f++) {
      const lines: string[] = []
      for (let i = 0; i < linesPerFile; i++) {
        const ts = new Date(Date.UTC(2026, 4, 1, 0, 0, 0) + (f * linesPerFile + i) * 1000).toISOString()
        lines.push(JSON.stringify(asst(ts, `big${f}`, Array.from({ length: perLine }, (_, k) => `t${f}-${i}-${k}`))))
      }
      put(`-Users-big/big${f}.jsonl`, lines)
    }
    // a large live capture too: 60k events with tool ids, half of them duplicating big1's synthesized calls
    const liveEvents: Array<Partial<TimelineEvent>> = [{ ts: '2026-05-01T00:00:00Z', sessionId: 'big0', projectId: '-Users-big', cwd: '/Users/big', hookType: 'SessionStart' }]
    for (let i = 0; i < 30_000; i++) {
      const ts = new Date(Date.UTC(2026, 4, 1, 0, 0, 0) + (5000 + i) * 1000).toISOString()
      liveEvents.push({ ts, sessionId: 'big1', projectId: '-Users-big', cwd: '/Users/big', hookType: 'PreToolUse', toolUseId: `t1-${i}-0` })
      liveEvents.push({ ts, sessionId: 'liveonly', projectId: '-Users-big', cwd: '/Users/big', hookType: 'PreToolUse', toolUseId: `lo-${i}` })
    }
    live(liveEvents)
    const sc = new SessionScanner()
    const out = await sc.summaries()
    expect(sc.stats.eventsSeen).toBeGreaterThanOrEqual(260_000) // synthesized + live, all streamed
    expect(sc.stats.peakRetained).toBeLessThanOrEqual(10)
    expect(sc.stats.cachedSessions).toBe(files + 3) // one aggregate per session per file: 8 transcripts + big0, big1, liveonly in the live file
    expect(sc.stats.cachedKeys).toBe(60_000) // 8 bytes per live tool key is all that stays per event
    expect(out).toHaveLength(files + 1)
    expect(out.find((s) => s.sessionId === 'big0')).toMatchObject({ eventCount: linesPerFile * perLine + 1, hasLiveCapture: true })
    // big1: 25000 synthesized minus the 5000 whose id t1-i-0 is also live, plus all 30000 live events
    expect(out.find((s) => s.sessionId === 'big1')).toMatchObject({ eventCount: linesPerFile * perLine + 30_000 - 5000 })
    expect(out.find((s) => s.sessionId === 'liveonly')).toMatchObject({ eventCount: 30_000 })
    await sc.summaries()
    expect(sc.stats.lastFilesRead).toBe(0) // the big live file is cached too
  }, 60_000)
})
