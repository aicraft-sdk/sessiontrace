import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync, chmodSync, unlinkSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionScanner } from './session-scan.js'
import type { TimelineEvent } from './types.js'

// The entry cap must never change an answer (a long-lived scanner equals a from-scratch one) and a store
// slightly above the cap must degrade gracefully (only the overflow is re-read per call).

let root: string
let liveDir: string
const saved = { cfg: process.env['CLAUDE_CONFIG_DIR'], live: process.env['TOKENTRACKER_TIMELINE_DIR'], verbose: process.env['TOKENTRACKER_VERBOSE'] }
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
const NOW = new Date('2026-05-01T12:00:00Z')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ss-cap-'))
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
  try { chmodSync(join(root, 'claude', 'projects', '-p'), 0o755) } catch { /* not created */ }
  rmSync(root, { recursive: true, force: true })
})

const prompt = (ts: string, sid: string) => ({ type: 'user', timestamp: ts, sessionId: sid, message: { role: 'user', content: 'hi' } })
const toolResult = (ts: string, sid: string, id: string) => ({
  type: 'user', timestamp: ts, sessionId: sid, uuid: `u-${ts}-${id}`,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
})
const liveEv = (ts: string, sid: string, id: string): Partial<TimelineEvent> =>
  ({ ts, sessionId: sid, hookType: 'PostToolUse', toolUseId: id, projectId: 'p', cwd: '/p' })

function putT(rel: string, lines: object[]): string {
  const file = join(root, 'claude', 'projects', rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}
function putL(name: string, events: Array<Partial<TimelineEvent>>): string {
  const file = join(liveDir, name)
  writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  return file
}
const fresh = (): Promise<unknown> => new SessionScanner().summaries(NOW)

describe('an evicted live capture still invalidates what it deduped', () => {
  it('maxCacheEntries 3: evict the live file, delete it, and the long-lived answer equals a fresh scanner', async () => {
    const L = putL('L.jsonl', [liveEv('2026-05-01T10:00:00Z', 'S', 'tu-X')])
    putT('-p/T.jsonl', [prompt('2026-05-01T09:00:00Z', 'S'), toolResult('2026-05-01T10:00:01Z', 'S', 'tu-X')])
    const sc = new SessionScanner({ maxCacheEntries: 3 })
    await sc.summaries(NOW)
    putT('-p/f1.jsonl', [prompt('2026-05-01T08:00:00Z', 'F1')])
    putT('-p/f2.jsonl', [prompt('2026-05-01T08:00:01Z', 'F2')])
    await sc.summaries(NOW)
    unlinkSync(L)
    const after = await sc.summaries(NOW)
    expect(after).toEqual(await fresh())
    const s = (after as Array<{ sessionId: string; eventCount: number; lastTs: string; lastHookType: string }>).find((x) => x.sessionId === 'S')
    expect(s).toMatchObject({ eventCount: 2, lastTs: '2026-05-01T10:00:01Z', lastHookType: 'PostToolUse' })
  })
})

describe('the live-entry backstop cap keeps a full revalidation until a scan has actually done it', () => {
  it('maxLiveEntries 1: an evicted live file that is deleted later still invalidates the transcript it deduped', async () => {
    const L1 = putL('a.jsonl', [liveEv('2026-05-01T10:00:00Z', 'S', 'tu-X')])
    putL('b.jsonl', [liveEv('2026-05-01T10:30:00Z', 'Q', 'tu-Y')])
    putT('-p/T.jsonl', [prompt('2026-05-01T09:00:00Z', 'S'), toolResult('2026-05-01T10:00:01Z', 'S', 'tu-X')])
    const sc = new SessionScanner({ maxLiveEntries: 1 })
    await sc.summaries(NOW)
    await sc.summaries(NOW)
    unlinkSync(L1)
    expect(await sc.summaries(NOW)).toEqual(await fresh())
    expect(await sc.summaries(NOW)).toEqual(await fresh())
  })
})

describe('a store slightly above the cap degrades gracefully', () => {
  it('101 files at cap 100: a warm scan re-reads only the overflow, not every file', async () => {
    for (let i = 0; i < 101; i++) putT(`-p/s${String(i).padStart(3, '0')}.jsonl`, [prompt('2026-05-01T09:00:00Z', `s${i}`)])
    const sc = new SessionScanner({ maxCacheEntries: 100 })
    await sc.summaries(NOW)
    for (let k = 0; k < 3; k++) {
      expect(await sc.summaries(NOW)).toEqual(await fresh())
      expect(sc.stats.lastFilesRead).toBeLessThanOrEqual(1)
      expect(sc.stats.cachedFiles).toBeLessThanOrEqual(100)
    }
  })

  it('102 files at cap 100: re-reads at most the 2 overflow files and the warning names the overflow behavior', async () => {
    process.env['TOKENTRACKER_VERBOSE'] = '1'
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    for (let i = 0; i < 102; i++) putT(`-p/s${String(i).padStart(3, '0')}.jsonl`, [prompt('2026-05-01T09:00:00Z', `s${i}`)])
    const sc = new SessionScanner({ maxCacheEntries: 100 })
    await sc.summaries(NOW)
    await sc.summaries(NOW)
    expect(sc.stats.lastFilesRead).toBeLessThanOrEqual(2)
    const msgs = err.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('cache is full'))
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatch(/re-reads? the overflow/)
  })
})

// Deterministic PRNG (mulberry32).
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('property: a long-lived scanner with a tiny cap equals a fresh scanner after every operation', () => {
  for (const cap of [3, 6]) {
    it(`cap ${cap}, 60 seeds x 20 steps`, async () => {
      const SIDS = ['A', 'B', 'C']
      const TOOLS = ['t1', 't2', 't3', 't4']
      for (let seed = 1; seed <= 60; seed++) {
        const r = rng(seed * 7919 + cap)
        const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
        rmSync(root, { recursive: true, force: true })
        mkdirSync(liveDir, { recursive: true })
        let clock = 0
        const ts = (): string => new Date(Date.UTC(2026, 4, 1, 8, 0, 0) + (clock++) * 1000).toISOString()
        const liveFiles = new Map<string, Array<Partial<TimelineEvent>>>()
        const trFiles = new Set<string>()
        const sc = new SessionScanner({ maxCacheEntries: cap })
        const log: string[] = []
        const newEv = (): Partial<TimelineEvent> =>
          r() < 0.8 ? liveEv(ts(), pick(SIDS), pick(TOOLS)) : { ts: ts(), sessionId: pick(SIDS), hookType: 'SessionStart', projectId: 'p', cwd: '/p' }
        for (let step = 0; step < 20; step++) {
          const op = Math.floor(r() * (isRoot ? 5 : 6))
          const lname = `l${Math.floor(r() * 4)}.jsonl`
          const tname = `-p/t${Math.floor(r() * 5)}.jsonl`
          if (op === 0) { // append live
            const evs = [...(liveFiles.get(lname) ?? []), newEv()]
            liveFiles.set(lname, evs)
            putL(lname, evs)
            log.push(`append ${lname}`)
          } else if (op === 1) { // rewrite live
            const evs = [newEv(), ...(r() < 0.5 ? [newEv()] : [])]
            liveFiles.set(lname, evs)
            putL(lname, evs)
            log.push(`rewrite ${lname}`)
          } else if (op === 2) { // delete live
            if (liveFiles.delete(lname)) unlinkSync(join(liveDir, lname))
            log.push(`delete ${lname}`)
          } else if (op === 3) { // add transcript
            const sid = pick(SIDS)
            const lines = [prompt(ts(), sid), toolResult(ts(), sid, pick(TOOLS))]
            putT(tname, lines)
            trFiles.add(tname)
            log.push(`add ${tname}`)
          } else if (op === 4) { // remove transcript
            const f = join(root, 'claude', 'projects', tname)
            if (existsSync(f)) unlinkSync(f)
            trFiles.delete(tname)
            log.push(`remove ${tname}`)
          } else { // chmod a transcript dir to unreadable and back (partial listings keep cached entries)
            const dir = join(root, 'claude', 'projects', '-p')
            if (existsSync(dir)) {
              chmodSync(dir, 0o000)
              try { await sc.summaries(NOW) } finally { chmodSync(dir, 0o755) }
            }
            log.push('chmod')
          }
          const got = await sc.summaries(NOW)
          const want = await fresh()
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            throw new Error(`diverged at cap ${cap} seed ${seed} step ${step}: ${log.join(' | ')}`)
          }
        }
      }
    }, 120_000)
  }
})
