import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync, chmodSync, truncateSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionScanner, TimelineTooLargeError, type SessionSummary } from './session-scan.js'
import { listClaudeTranscripts, synthesizeClaudeTimeline } from './synthesize.js'
import { readEvents } from './store.js'
import type { TimelineEvent } from './types.js'

// Remediation specs for the findings the silent-failure hunter raised against the first serve OOM fix.

let root: string
let liveDir: string
const saved = { cfg: process.env['CLAUDE_CONFIG_DIR'], live: process.env['TOKENTRACKER_TIMELINE_DIR'], verbose: process.env['TOKENTRACKER_VERBOSE'] }
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
const chmodIt = isRoot ? it.skip : it

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ss-harden-'))
  liveDir = join(root, 'live')
  mkdirSync(liveDir)
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['TOKENTRACKER_TIMELINE_DIR'] = liveDir
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const [k, v] of [['CLAUDE_CONFIG_DIR', saved.cfg], ['TOKENTRACKER_TIMELINE_DIR', saved.live], ['TOKENTRACKER_VERBOSE', saved.verbose]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  // restore modes so rmSync can descend into anything a spec locked
  try { chmodSync(join(root, 'claude', 'projects', '-Users-a-proj1'), 0o755) } catch { /* not created */ }
  rmSync(root, { recursive: true, force: true })
})

const asst = (ts: string, sid: string, ids: string[], extra: object = {}) => ({
  type: 'assistant', timestamp: ts, sessionId: sid, uuid: `u-${ts}-${ids.join('')}`,
  message: { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Read', input: { f: id } })) }, ...extra,
})
const prompt = (ts: string, sid: string, text = 'hi') => ({ type: 'user', timestamp: ts, sessionId: sid, message: { role: 'user', content: text } })

function put(rel: string, lines: object[]): string {
  const file = join(root, 'claude', 'projects', rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}
const LIVE = { projectId: '-Users-a-proj1', cwd: '/Users/a/proj1' }
function live(events: Array<Partial<TimelineEvent>>, name = 'p__s.jsonl'): string {
  const file = join(liveDir, name)
  writeFileSync(file, events.map((e) => JSON.stringify({ ...LIVE, ...e })).join('\n') + '\n')
  return file
}

// Oracle copies of the retired load-everything path (global `hookType:toolUseId` dedupe).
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
    if (!e.sessionId) continue
    const arr = groups.get(e.sessionId)
    if (arr) arr.push(e); else groups.set(e.sessionId, [e])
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
      hasLiveCapture: evts.some((e) => e.hookType === 'SessionStart' || e.hookType === 'Stop'),
    })
  }
  out.sort((a, b) => b.lastTs.localeCompare(a.lastTs))
  return out
}
const ids = (s: SessionSummary[]): string[] => s.map((x) => x.sessionId).sort()
const NOW = new Date('2026-05-01T10:05:00Z')

describe('H1: a read failure is reported, never cached as an empty complete file', () => {
  chmodIt('a transcript unreadable during the first scan is flagged partial, then picked up once readable again (mtime and size unchanged)', async () => {
    put('-Users-a-proj1/ok.jsonl', [prompt('2026-05-01T10:00:00Z', 'ok')])
    const locked = put('-Users-a-proj1/locked.jsonl', [prompt('2026-05-01T10:00:01Z', 'locked')])
    const sc = new SessionScanner()
    chmodSync(locked, 0o000)
    const meta = { partial: false }
    const first = await sc.summaries(NOW, meta)
    expect(ids(first)).toEqual(['ok'])
    expect(meta.partial).toBe(true)
    chmodSync(locked, 0o644) // ctime moves, mtime and size do not
    const meta2 = { partial: false }
    const second = await sc.summaries(NOW, meta2)
    expect(ids(second)).toEqual(['locked', 'ok'])
    expect(meta2.partial).toBe(false)
  })

  chmodIt('the same holds for a live-capture file', async () => {
    put('-Users-a-proj1/ok.jsonl', [prompt('2026-05-01T10:00:00Z', 'ok')])
    const locked = live([{ ts: '2026-05-01T10:00:05Z', sessionId: 'liveonly', hookType: 'SessionStart' }])
    const sc = new SessionScanner()
    chmodSync(locked, 0o000)
    const meta = { partial: false }
    expect(ids(await sc.summaries(NOW, meta))).toEqual(['ok'])
    expect(meta.partial).toBe(true)
    chmodSync(locked, 0o644)
    expect(ids(await sc.summaries(NOW))).toEqual(['liveonly', 'ok'])
  })
})

describe('H2: only ENOENT means "disappeared"', () => {
  chmodIt('an unreadable project dir is warned about once, flags the summary partial and does not evict its cached files', async () => {
    process.env['TOKENTRACKER_VERBOSE'] = '1'
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    put('-Users-b-proj2/s2.jsonl', [prompt('2026-05-01T10:00:01Z', 's2')])
    const sc = new SessionScanner()
    expect(ids(await sc.summaries(NOW))).toEqual(['s1', 's2'])
    expect(sc.stats.cachedFiles).toBe(2)

    const dir = join(root, 'claude', 'projects', '-Users-a-proj1')
    chmodSync(dir, 0o000)
    const meta = { partial: false }
    const during = await sc.summaries(NOW, meta)
    // cycle 2: the retained entry is still OUTPUT (flagged partial), not silently dropped from the list
    expect(ids(during)).toEqual(['s1', 's2'])
    expect(meta.partial).toBe(true)
    expect(sc.stats.cachedFiles).toBe(2) // s1's entry survives the transient listing error
    const warned = err.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('-Users-a-proj1'))
    expect(warned).toHaveLength(1)

    chmodSync(dir, 0o755)
    const meta2 = { partial: false }
    expect(ids(await sc.summaries(NOW, meta2))).toEqual(['s1', 's2'])
    expect(sc.stats.lastFilesRead).toBe(0) // served from the surviving cache entry
    expect(meta2.partial).toBe(false)
  })

  it('a project dir that really disappeared (ENOENT) is not partial and is evicted', async () => {
    put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    put('-Users-b-proj2/s2.jsonl', [prompt('2026-05-01T10:00:01Z', 's2')])
    const sc = new SessionScanner()
    await sc.summaries(NOW)
    rmSync(join(root, 'claude', 'projects', '-Users-b-proj2'), { recursive: true })
    const meta = { partial: false }
    expect(ids(await sc.summaries(NOW, meta))).toEqual(['s1'])
    expect(meta.partial).toBe(false)
    expect(sc.stats.cachedFiles).toBe(1)
  })

  chmodIt('timeline() flags an unreadable project dir partial too', async () => {
    put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    put('-Users-b-proj2/s2.jsonl', [prompt('2026-05-01T10:00:01Z', 's2')])
    chmodSync(join(root, 'claude', 'projects', '-Users-a-proj1'), 0o000)
    const meta = { partial: false }
    const events = await new SessionScanner().timeline({}, { meta })
    expect(events.map((e) => e.sessionId)).toEqual(['s2'])
    expect(meta.partial).toBe(true)
  })
})

describe('cycle 2: retained and failed entries are still reported', () => {
  chmodIt('sessions cached under an unreadable project dir stay in summaries (partial), equal to the full result', async () => {
    put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1'), prompt('2026-05-01T10:00:09Z', 's1')])
    put('-Users-b-proj2/s2.jsonl', [prompt('2026-05-01T10:00:01Z', 's2')])
    const sc = new SessionScanner()
    const full = await sc.summaries(NOW)
    chmodSync(join(root, 'claude', 'projects', '-Users-a-proj1'), 0o000)
    const meta = { partial: false }
    expect(await sc.summaries(NOW, meta)).toEqual(full)
    expect(meta.partial).toBe(true)
  })

  chmodIt('a live file that fails to read once keeps deduping: no double counting, recovers next call', async () => {
    put('-Users-a-proj1/S1.jsonl', [asst('2026-05-01T10:00:01Z', 'S1', ['tu-shared']), prompt('2026-05-01T10:00:02Z', 'S1')])
    const file = live([{ ts: '2026-05-01T10:00:01Z', sessionId: 'S9', hookType: 'PreToolUse', toolUseId: 'tu-shared' }])
    const sc = new SessionScanner()
    const before = await sc.summaries(NOW)
    expect(before.find((s) => s.sessionId === 'S1')!.eventCount).toBe(1)
    appendFileSync(file, JSON.stringify({ ...LIVE, ts: '2026-05-01T10:00:03Z', sessionId: 'S9', hookType: 'Stop' }) + '\n') // new sig
    chmodSync(file, 0o000)
    const meta = { partial: false }
    const during = await sc.summaries(NOW, meta)
    expect(meta.partial).toBe(true)
    expect(during.find((s) => s.sessionId === 'S1')!.eventCount).toBe(1) // not 2: tu-shared still deduped
    expect(ids(during)).toEqual(['S1', 'S9'])
    chmodSync(file, 0o644)
    const meta2 = { partial: false }
    const after = await sc.summaries(NOW, meta2)
    expect(meta2.partial).toBe(false)
    expect(after).toEqual(oldSummarize(await oldLoadTimeline(), NOW))
  })

  it('a live file that is really gone (ENOENT at read time) is dropped, so its twin comes back', async () => {
    put('-Users-a-proj1/S1.jsonl', [asst('2026-05-01T10:00:01Z', 'S1', ['tu-shared'])])
    const file = live([{ ts: '2026-05-01T10:00:01Z', sessionId: 'S9', hookType: 'PreToolUse', toolUseId: 'tu-shared' }])
    const st = statSync(file)
    let stale = false
    const sc = new SessionScanner({
      listLive: async function* () { yield { filePath: file, size: st.size + (stale ? 1 : 0), mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev } },
    })
    expect(ids(await sc.summaries(NOW))).toEqual(['S9'])
    rmSync(file)
    stale = true
    const meta = { partial: false }
    const after = await sc.summaries(NOW, meta)
    expect(ids(after)).toEqual(['S1'])
    expect(meta.partial).toBe(false) // ENOENT is "gone", same as the listing rule: not an incomplete view
  })
})

describe('cycle 3: a transient failure on a transcript keeps what we knew, like a live file', () => {
  chmodIt('an appended transcript that fails to read stays in summaries (partial), is selectable by ?session=, and recovers next call', async () => {
    const f = put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    put('-Users-b-proj2/s2.jsonl', [prompt('2026-05-01T10:00:01Z', 's2')])
    const sc = new SessionScanner()
    const before = await sc.summaries(NOW)
    appendFileSync(f, JSON.stringify(prompt('2026-05-01T10:00:09Z', 's1')) + '\n') // new sig
    chmodSync(f, 0o000)
    const meta = { partial: false }
    const during = await sc.summaries(NOW, meta)
    expect(meta.partial).toBe(true)
    expect(during).toEqual(before) // the old parts, not a vanished session
    const reads = sc.stats.timelineFilesRead
    const tmeta = { partial: false }
    expect(await sc.timeline({ session: 's1' }, { meta: tmeta })).toEqual([]) // strict read fails
    expect(sc.stats.timelineFilesRead).toBe(reads + 1) // ...but the file was attempted
    expect(tmeta.partial).toBe(true)
    chmodSync(f, 0o644)
    const meta2 = { partial: false }
    const after = await sc.summaries(NOW, meta2)
    expect(meta2.partial).toBe(false)
    expect(after.find((s) => s.sessionId === 's1')!.eventCount).toBe(2)
  })

  chmodIt('a retained transcript is not served when a live key it holds changed since (dedupe stays global)', async () => {
    const f = put('-Users-a-proj1/S1.jsonl', [asst('2026-05-01T10:00:01Z', 'S1', ['tu-shared']), prompt('2026-05-01T10:00:02Z', 'S1')])
    const lf = live([{ ts: '2026-05-01T10:00:00Z', sessionId: 'S9', hookType: 'SessionStart' }])
    const sc = new SessionScanner()
    expect((await sc.summaries(NOW)).find((s) => s.sessionId === 'S1')!.eventCount).toBe(2)
    appendFileSync(lf, JSON.stringify({ ...LIVE, ts: '2026-05-01T10:00:01Z', sessionId: 'S9', hookType: 'PreToolUse', toolUseId: 'tu-shared' }) + '\n')
    appendFileSync(f, JSON.stringify(prompt('2026-05-01T10:00:09Z', 'S1')) + '\n')
    chmodSync(f, 0o000)
    const meta = { partial: false }
    const during = await sc.summaries(NOW, meta)
    expect(meta.partial).toBe(true)
    expect(ids(during)).toEqual(['S9']) // the stale S1 parts still counted tu-shared: not retained
    chmodSync(f, 0o644)
    expect(await sc.summaries(NOW)).toEqual(oldSummarize(await oldLoadTimeline(), NOW))
  })

  it('a transcript that is really gone (ENOENT at read time) is still dropped', async () => {
    const f = put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    const st = statSync(f)
    let stale = false
    const sc = new SessionScanner({
      listFiles: async function* () { yield { filePath: f, projectDir: '-Users-a-proj1', size: st.size + (stale ? 1 : 0), mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev } },
    })
    expect(ids(await sc.summaries(NOW))).toEqual(['s1'])
    rmSync(f)
    stale = true
    const meta = { partial: false }
    expect(ids(await sc.summaries(NOW, meta))).toEqual([])
    expect(meta.partial).toBe(false)
  })
})

describe('cycle 3: a negative-cache check stops walking once the caller is gone', () => {
  it('aborting during the listing walk of a negative hit throws instead of finishing the walk', async () => {
    put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    let yielded = 0
    let live = false
    const ac = new AbortController()
    const sc = new SessionScanner({
      nowMs: () => 1_000_000,
      negativeTtlMs: 5000,
      listFiles: async function* () {
        for (let i = 0; i < 50; i++) {
          if (live) { yielded++; if (yielded === 2) ac.abort() }
          yield { filePath: join(root, `claude/projects/-Users-a-proj1/s1.jsonl`), projectDir: '-Users-a-proj1', size: 1, mtimeMs: i, ino: 1, dev: 1 }
        }
      },
    })
    await sc.timeline({ session: 'nope' }) // may be partial-free: unknown id is remembered
    live = true
    await expect(sc.timeline({ session: 'nope' }, { signal: ac.signal })).rejects.toThrow()
    expect(yielded).toBeLessThan(10)
  })
})

describe('M1: dedupe is global again (live id under one session removes its synthesized twin under another)', () => {
  it('live S9 and transcript S1 sharing a tool id: only the S9 event survives, in summaries and in timeline', async () => {
    put('-Users-a-proj1/S1.jsonl', [asst('2026-05-01T10:00:01Z', 'S1', ['tu-shared']), asst('2026-05-01T10:00:02Z', 'S1', ['tu-own'])])
    live([{ ts: '2026-05-01T10:00:01Z', sessionId: 'S9', hookType: 'PreToolUse', toolUseId: 'tu-shared' }])
    const sc = new SessionScanner()
    const old = await oldLoadTimeline()
    expect(old.filter((e) => e.toolUseId === 'tu-shared').map((e) => e.sessionId)).toEqual(['S9']) // oracle sanity
    expect(await sc.summaries(NOW)).toEqual(oldSummarize(old, NOW))
    expect(await sc.timeline({})).toEqual(old)
    expect(await sc.timeline({ session: 'S1' })).toEqual(old.filter((e) => e.sessionId === 'S1'))
  })

  it('a live file that changes later re-scans only the transcripts whose keys it now matches, and the result keeps equalling the oracle', async () => {
    put('-Users-a-proj1/S1.jsonl', [asst('2026-05-01T10:00:01Z', 'S1', ['tu-shared'])])
    put('-Users-a-proj1/S2.jsonl', [asst('2026-05-01T10:00:02Z', 'S2', ['tu-other'])])
    put('-Users-a-proj1/S3.jsonl', [prompt('2026-05-01T10:00:03Z', 'S3')])
    const file = live([{ ts: '2026-05-01T10:00:00Z', sessionId: 'S9', hookType: 'SessionStart' }])
    const sc = new SessionScanner()
    await sc.summaries(NOW)
    expect(sc.stats.lastFilesRead).toBe(4)

    appendFileSync(file, JSON.stringify({ ...LIVE, ts: '2026-05-01T10:00:01Z', sessionId: 'S9', hookType: 'PreToolUse', toolUseId: 'tu-shared' }) + '\n')
    const after = await sc.summaries(NOW)
    expect(sc.stats.lastFilesRead).toBe(2) // the live file and S1 (which holds tu-shared); S2 and S3 stay cached
    expect(after).toEqual(oldSummarize(await oldLoadTimeline(), NOW))
    expect(ids(after)).toEqual(['S2', 'S3', 'S9'])

    rmSync(file) // the twin comes back when the live capture disappears
    const gone = await sc.summaries(NOW)
    expect(sc.stats.lastFilesRead).toBe(1) // only S1
    expect(gone).toEqual(oldSummarize(await oldLoadTimeline(), NOW))
    expect(ids(gone)).toEqual(['S1', 'S2', 'S3'])
  })

  it('a live change too big to track key by key falls back to re-reading every transcript and stays correct', async () => {
    put('-Users-a-proj1/S1.jsonl', [asst('2026-05-01T10:00:01Z', 'S1', ['tu-shared'])])
    put('-Users-a-proj1/S2.jsonl', [asst('2026-05-01T10:00:02Z', 'S2', ['tu-other'])])
    const file = live([{ ts: '2026-05-01T10:00:00Z', sessionId: 'S9', hookType: 'SessionStart' }])
    const sc = new SessionScanner()
    await sc.summaries(NOW)
    const bulk: string[] = []
    for (let i = 0; i < 200_100; i++) bulk.push(JSON.stringify({ ...LIVE, ts: '2026-05-01T10:00:01Z', sessionId: 'S9', hookType: 'PreToolUse', toolUseId: i === 77 ? 'tu-shared' : `bulk-${i}` }))
    appendFileSync(file, bulk.join('\n') + '\n')
    const after = await sc.summaries(NOW)
    expect(sc.stats.lastFilesRead).toBe(3) // the live file and both transcripts: the key set was too big to diff
    expect(after).toEqual(oldSummarize(await oldLoadTimeline(), NOW))
    expect(ids(after)).toEqual(['S2', 'S9'])
  }, 30_000)

  it('timeline() only keys in-window live events: the transcript twin of an out-of-window live event is not deduped by it', async () => {
    put('-Users-a-proj1/S1.jsonl', [asst('2026-05-02T10:00:00Z', 'S1', ['tu-edge'])])
    live([{ ts: '2026-05-01T10:00:00Z', sessionId: 'S1', hookType: 'PreToolUse', toolUseId: 'tu-edge' }])
    const events = await new SessionScanner().timeline({ since: '2026-05-02T00:00:00Z' })
    expect(events.map((e) => [e.sessionId, e.ts])).toEqual([['S1', '2026-05-02T10:00:00Z']])
  })
})

describe('M2: the entry cap evicts the oldest entry instead of silently refusing new ones', () => {
  it('stays within the cap, keeps results correct, and warns once when the cap is first hit', async () => {
    process.env['TOKENTRACKER_VERBOSE'] = '1'
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    for (let i = 0; i < 4; i++) put(`-Users-a-proj1/s${i}.jsonl`, [prompt(`2026-05-01T10:00:0${i}Z`, `s${i}`)])
    const sc = new SessionScanner({ maxCacheEntries: 2 })
    const first = await sc.summaries(NOW)
    expect(ids(first)).toEqual(['s0', 's1', 's2', 's3'])
    expect(sc.stats.cachedFiles).toBe(2)
    expect(first).toEqual(oldSummarize(await oldLoadTimeline(), NOW))
    await sc.summaries(NOW)
    expect(sc.stats.cachedFiles).toBe(2)
    const capWarnings = err.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('cache is full'))
    expect(capWarnings).toHaveLength(1)
  })
})

describe('H4: the response budget counts real serialized bytes', () => {
  it('throws for a cap one byte below the real JSON size and passes at the exact size, even for quote-heavy payloads', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => ({
      type: 'assistant', timestamp: `2026-05-01T10:00:${String(i).padStart(2, '0')}Z`, sessionId: 'q', uuid: `u${i}`,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { cmd: '"quoted" \\ back\n'.repeat(50) } }] },
    }))
    put('-Users-a-proj1/q.jsonl', lines)
    const events = await new SessionScanner().timeline({})
    const real = Buffer.byteLength(JSON.stringify(events))
    await expect(new SessionScanner({ maxTimelineBytes: real - 1 }).timeline({})).rejects.toBeInstanceOf(TimelineTooLargeError)
    expect(await new SessionScanner({ maxTimelineBytes: real }).timeline({})).toHaveLength(20)
  })
})

describe('H3: a timeline scan stops when its caller goes away', () => {
  it('an already-aborted signal reads no file; aborting while walking stops before the remaining files', async () => {
    for (let i = 0; i < 5; i++) put(`-Users-a-proj1/s${i}.jsonl`, [prompt(`2026-05-01T10:00:0${i}Z`, `s${i}`)])
    const pre = new AbortController()
    pre.abort()
    const sc0 = new SessionScanner()
    await expect(sc0.timeline({}, { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(sc0.stats.timelineFilesRead).toBe(0)

    const ac = new AbortController()
    let listed = 0
    const sc = new SessionScanner({
      listFiles: async function* (report) {
        for await (const f of listClaudeTranscripts(report)) {
          listed++
          if (listed === 2) ac.abort()
          yield f
        }
      },
    })
    await expect(sc.timeline({}, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(sc.stats.timelineFilesRead).toBeLessThan(2)
  })
})

describe('L2: unknown ?session= ids are negatively cached briefly', () => {
  it('repeated lookups of an unknown id within the TTL do not re-walk; after the TTL they do; a known id is never negative', async () => {
    put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    let t = 1_000_000
    const sc = new SessionScanner({ nowMs: () => t, negativeTtlMs: 5000 })
    expect(await sc.timeline({ session: 'nope' })).toEqual([])
    expect(await sc.timeline({ session: 'nope' })).toEqual([])
    expect(await sc.timeline({ session: 'nope' })).toEqual([])
    expect(sc.stats.scans).toBe(1)
    t += 6000
    expect(await sc.timeline({ session: 'nope' })).toEqual([])
    expect(sc.stats.scans).toBe(2)
    expect((await sc.timeline({ session: 's1' })).map((e) => e.sessionId)).toEqual(['s1'])
  })

  it('a session that appears after a negative hit is found once the TTL passes', async () => {
    let t = 0
    const sc = new SessionScanner({ nowMs: () => t, negativeTtlMs: 5000 })
    expect(await sc.timeline({ session: 'late' })).toEqual([])
    put('-Users-a-proj1/late.jsonl', [prompt('2026-05-01T10:00:00Z', 'late')])
    t += 5001
    expect((await sc.timeline({ session: 'late' })).map((e) => e.sessionId)).toEqual(['late'])
  })
})

describe('cycle 2: the negative cache is validated against the listing', () => {
  it('a session created inside the TTL is found at once; an unchanged store still answers from the negative entry', async () => {
    put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    const sc = new SessionScanner({ nowMs: () => 1_000_000, negativeTtlMs: 5000 })
    expect(await sc.timeline({ session: 'late' })).toEqual([])
    expect(await sc.timeline({ session: 'late' })).toEqual([])
    expect(sc.stats.scans).toBe(1) // unchanged: no re-scan
    put('-Users-a-proj1/late.jsonl', [prompt('2026-05-01T10:00:05Z', 'late')])
    expect((await sc.timeline({ session: 'late' })).map((e) => e.sessionId)).toEqual(['late'])
    expect(sc.stats.scans).toBe(2)
  })

  it('a session appended to an existing transcript inside the TTL is found at once too', async () => {
    const f = put('-Users-a-proj1/s1.jsonl', [prompt('2026-05-01T10:00:00Z', 's1')])
    const sc = new SessionScanner({ nowMs: () => 1_000_000, negativeTtlMs: 5000 })
    expect(await sc.timeline({ session: 'appended' })).toEqual([])
    appendFileSync(f, JSON.stringify(prompt('2026-05-01T10:00:09Z', 'appended')) + '\n')
    expect((await sc.timeline({ session: 'appended' })).map((e) => e.sessionId)).toEqual(['appended'])
  })
})

describe('L3: an oversize file is skipped loudly, not silently', () => {
  it('warns once, flags the snapshot partial every time, and does not re-read it', async () => {
    process.env['TOKENTRACKER_VERBOSE'] = '1'
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    put('-Users-a-proj1/ok.jsonl', [prompt('2026-05-01T10:00:00Z', 'ok')])
    const big = put('-Users-a-proj1/big.jsonl', [prompt('2026-05-01T10:00:01Z', 'big')])
    truncateSync(big, 129 * 1024 * 1024) // sparse, past MAX_SESSION_FILE_BYTES
    const sc = new SessionScanner()
    const m1 = { partial: false }
    expect(ids(await sc.summaries(NOW, m1))).toEqual(['ok'])
    expect(m1.partial).toBe(true)
    const m2 = { partial: false }
    await sc.summaries(NOW, m2)
    expect(m2.partial).toBe(true)
    expect(sc.stats.lastFilesRead).toBe(0)
    const oversize = err.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('oversize') && m.includes('big.jsonl'))
    expect(oversize).toHaveLength(1)
  })
})
