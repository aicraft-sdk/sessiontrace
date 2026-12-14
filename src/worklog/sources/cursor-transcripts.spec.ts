import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Probe } from '../project-root.js'
import { NO_WORKSPACE_KEY } from './cursor.js'
import { decodeProjectDir, FOUND_TTL_MS, MISS_TTL_MS, readCursorTranscripts, type DecodeMemo } from './cursor-transcripts.js'

const base = mkdtempSync(join(tmpdir(), 'tt-cursor-tr-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const MIN = 60_000
const MTIME = Date.UTC(2026, 8, 30, 9, 7, 40) // floors to 09:07:00Z

const DIRS = new Set(['/Users', '/Users/a', '/Users/a/b', '/Users/a/b/c', '/Users/a/b-c', '/Users/a/d.e', '/Users/a/d.e/f'])
const probe: Probe = { stat: (p) => (DIRS.has(p) ? 'dir' : null), readFile: () => null }
const resolve = (p: string) => ({ key: p, name: p.split('/').pop() ?? p, path: p })
const never = () => false

function userLine(text: string): string {
  return JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text }] } })
}

let n = 0
function transcripts(files: Record<string, string | { content: string; mtimeMs?: number }>): string {
  const dir = join(base, `b${n++}`)
  for (const [rel, v] of Object.entries(files)) {
    const f = join(dir, 'projects', rel)
    mkdirSync(join(f, '..'), { recursive: true })
    const content = typeof v === 'string' ? v : v.content
    writeFileSync(f, content)
    const t = (typeof v === 'string' ? MTIME : v.mtimeMs ?? MTIME) / 1000
    utimesSync(f, t, t)
  }
  return dir
}

const read = (baseDir: string, extra: Partial<Parameters<typeof readCursorTranscripts>[0]> = {}) =>
  readCursorTranscripts({ baseDir, sinceMs: 0, knownIds: new Set(), resolve, isExcluded: never, probe, memo: new Map(), ...extra })

describe('decodeProjectDir', () => {
  it('encoded dir decodes to an existing path', () => {
    expect(decodeProjectDir('Users-a-b-c', probe, new Map())).toBe('/Users/a/b/c')
  })
  it('prefers real names with dashes, dots and the directory that exists', () => {
    expect(decodeProjectDir('Users-a-b-c', { ...probe, stat: (p) => (p === '/Users' || p === '/Users/a' || p === '/Users/a/b-c' ? 'dir' : null) }, new Map())).toBe('/Users/a/b-c')
    expect(decodeProjectDir('Users-a-d-e-f', probe, new Map())).toBe('/Users/a/d.e/f')
  })
  it('returns null when nothing matches, numeric ids and the probe budget', () => {
    expect(decodeProjectDir('Users-zzz-nothing', probe, new Map())).toBeNull()
    expect(decodeProjectDir('1777998430938', probe, new Map())).toBeNull()
    // No full match is possible (any segment containing 'p' is not a directory), so the DFS must stop at the probe cap.
    let calls = 0
    const counting: Probe = { stat: (x) => { calls++; return x.includes('p') ? null : 'dir' }, readFile: () => null }
    expect(decodeProjectDir('a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p', counting, new Map())).toBeNull()
    expect(calls).toBeGreaterThan(1000)
    expect(calls).toBeLessThanOrEqual(4096)
  })
  it('memoizes per directory name', () => {
    let calls = 0
    const p: Probe = { stat: (x) => { calls++; return DIRS.has(x) ? 'dir' : null }, readFile: () => null }
    const memo: DecodeMemo = new Map()
    decodeProjectDir('Users-a-b-c', p, memo)
    const after = calls
    decodeProjectDir('Users-a-b-c', p, memo)
    expect(calls).toBe(after)
  })
})

describe('decodeProjectDir: what is and is not memoized', () => {
  it('a definitive miss is memoized, but only for the TTL', () => {
    let calls = 0
    const p: Probe = { stat: (x) => { calls++; return DIRS.has(x) ? 'dir' : null }, readFile: () => null }
    const memo: DecodeMemo = new Map()
    let clock = 1_000
    expect(decodeProjectDir('Users-zzz-nothing', p, memo, () => clock)).toBeNull()
    const first = calls
    expect(decodeProjectDir('Users-zzz-nothing', p, memo, () => clock + MISS_TTL_MS - 1)).toBeNull()
    expect(calls).toBe(first)
    expect(decodeProjectDir('Users-zzz-nothing', p, memo, () => clock + MISS_TTL_MS)).toBeNull()
    expect(calls).toBeGreaterThan(first)
  })

  it('a probe-cap result is not memoized (it is not a definitive miss)', () => {
    let calls = 0
    const counting: Probe = { stat: (x) => { calls++; return x.includes('p') ? null : 'dir' }, readFile: () => null }
    const memo: DecodeMemo = new Map()
    const name = 'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p'
    decodeProjectDir(name, counting, memo)
    const first = calls
    expect(first).toBeGreaterThan(1000)
    expect(memo.has(name)).toBe(false)
    decodeProjectDir(name, counting, memo)
    expect(calls).toBeGreaterThan(first)
  })

  it('a probe error is not memoized: the next call succeeds once the filesystem recovers', () => {
    let failing = true
    const flaky: Probe = {
      stat: (x) => {
        if (failing && x === '/Users/a') throw Object.assign(new Error('EIO: injected'), { code: 'EIO' })
        return DIRS.has(x) ? 'dir' : null
      },
      readFile: () => null,
    }
    const memo: DecodeMemo = new Map()
    expect(decodeProjectDir('Users-a-b-c', flaky, memo)).toBeNull()
    failing = false
    expect(decodeProjectDir('Users-a-b-c', flaky, memo)).toBe('/Users/a/b/c')
  })

  it('a probe error that is not an fs error is a bug and propagates', () => {
    const bad: Probe = { stat: () => { throw new TypeError('bug') }, readFile: () => null }
    expect(() => decodeProjectDir('Users-a', bad, new Map())).toThrow(TypeError)
  })
})

describe('decodeProjectDir: leading dot and space components', () => {
  const withDot = new Set(['/Users', '/Users/a', '/Users/a/.config', '/Users/a/.config/app', '/Users/a/ My Dir'])
  const dotProbe: Probe = { stat: (p) => (withDot.has(p) ? 'dir' : null), readFile: () => null }
  it('an empty token (a doubled dash) means the next component starts with a dot', () => {
    expect(decodeProjectDir('Users-a--config-app', dotProbe, new Map())).toBe('/Users/a/.config/app')
  })
  it('or with a space', () => {
    expect(decodeProjectDir('Users-a--My-Dir', { ...dotProbe, stat: (p) => (p === '/Users' || p === '/Users/a' || p === '/Users/a/ My Dir' ? 'dir' : null) }, new Map())).toBeNull()
    expect(decodeProjectDir('Users-a--My', { ...dotProbe, stat: (p) => (p === '/Users' || p === '/Users/a' || p === '/Users/a/ My' ? 'dir' : null) }, new Map())).toBe('/Users/a/ My')
  })
  it('a plain doubled dash still resolves a directory that really is spelled that way', () => {
    expect(decodeProjectDir('Users-a--b', { ...dotProbe, stat: (p) => (p === '/Users' || p === '/Users/a' || p === '/Users/a/b' ? 'dir' : null) }, new Map())).toBe('/Users/a/b')
  })
})

describe('decodeProjectDir: doubled-dash tokens prefer the dotted or spaced name', () => {
  const stat = (dirs: string[]): Probe => ({ stat: (p) => (dirs.includes(p) ? 'dir' : null), readFile: () => null })
  it('tries the dot before the plain name when both exist', () => {
    expect(decodeProjectDir('Users-a--config', stat(['/Users', '/Users/a', '/Users/a/config', '/Users/a/.config']), new Map())).toBe('/Users/a/.config')
  })
  it('tries the space before the plain name when both exist', () => {
    expect(decodeProjectDir('Users-a--x', stat(['/Users', '/Users/a', '/Users/a/x', '/Users/a/ x']), new Map())).toBe('/Users/a/ x')
  })
})

describe('decodeProjectDir: a found path is remembered only for a TTL', () => {
  it('is re-validated after FOUND_TTL_MS, so a removed directory stops decoding', () => {
    const dirs = new Set(['/Users', '/Users/a', '/Users/a/b'])
    const p: Probe = { stat: (x) => (dirs.has(x) ? 'dir' : null), readFile: () => null }
    const memo: DecodeMemo = new Map()
    const clock = 1_000_000
    expect(decodeProjectDir('Users-a-b', p, memo, () => clock)).toBe('/Users/a/b')
    dirs.delete('/Users/a/b')
    expect(decodeProjectDir('Users-a-b', p, memo, () => clock + FOUND_TTL_MS - 1)).toBe('/Users/a/b') // still trusted
    expect(decodeProjectDir('Users-a-b', p, memo, () => clock + FOUND_TTL_MS)).toBeNull() // validated again
  })
})

describe('decodeProjectDir: a transient probe error at TTL expiry', () => {
  it('keeps the old path and refreshes its age instead of forgetting a directory that still exists', () => {
    const dirs = new Set(['/Users', '/Users/a', '/Users/a/b'])
    let denied = false
    const p: Probe = {
      stat: (x) => {
        if (denied) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        return dirs.has(x) ? 'dir' : null
      },
      readFile: () => null,
    }
    const memo: DecodeMemo = new Map()
    const clock = 1_000_000
    expect(decodeProjectDir('Users-a-b', p, memo, () => clock)).toBe('/Users/a/b')
    denied = true
    const expired = clock + FOUND_TTL_MS
    expect(decodeProjectDir('Users-a-b', p, memo, () => expired)).toBe('/Users/a/b') // unknown, not "gone"
    expect(memo.get('Users-a-b')).toEqual({ path: '/Users/a/b', at: expired, renewals: 1 }) // age refreshed (no re-probe on the next poll), renewal counted
    expect(decodeProjectDir('Users-a-b', p, memo, () => expired + FOUND_TTL_MS - 1)).toBe('/Users/a/b')
  })

  it('keeps the old path for at most 6 consecutive renewals (about an hour), then drops it', () => {
    const dirs = new Set(['/Users', '/Users/a', '/Users/a/b'])
    let denied = false
    const p: Probe = {
      stat: (x) => {
        if (denied) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        return dirs.has(x) ? 'dir' : null
      },
      readFile: () => null,
    }
    const memo: DecodeMemo = new Map()
    let clock = 1_000_000
    expect(decodeProjectDir('Users-a-b', p, memo, () => clock)).toBe('/Users/a/b')
    denied = true
    for (let i = 1; i <= 6; i++) {
      clock += FOUND_TTL_MS
      expect(decodeProjectDir('Users-a-b', p, memo, () => clock)).toBe('/Users/a/b')
      expect(memo.get('Users-a-b')?.renewals).toBe(i)
    }
    clock += FOUND_TTL_MS
    expect(decodeProjectDir('Users-a-b', p, memo, () => clock)).toBeNull()
  })

  it('a successful re-validation resets the renewal count', () => {
    const dirs = new Set(['/Users', '/Users/a', '/Users/a/b'])
    let denied = false
    const p: Probe = {
      stat: (x) => {
        if (denied) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        return dirs.has(x) ? 'dir' : null
      },
      readFile: () => null,
    }
    const memo: DecodeMemo = new Map()
    let clock = 1_000_000
    decodeProjectDir('Users-a-b', p, memo, () => clock)
    denied = true
    for (let i = 0; i < 3; i++) { clock += FOUND_TTL_MS; decodeProjectDir('Users-a-b', p, memo, () => clock) }
    denied = false
    clock += FOUND_TTL_MS
    expect(decodeProjectDir('Users-a-b', p, memo, () => clock)).toBe('/Users/a/b')
    expect(memo.get('Users-a-b')?.renewals ?? 0).toBe(0)
  })

  it('an error on a sibling path (not the old path or its ancestors) does not keep a path that is now gone', () => {
    const p: Probe = {
      stat: (x) => {
        if (x === '/Users/a-b') throw Object.assign(new Error('io'), { code: 'EIO' })
        return x === '/Users' ? 'dir' : null // /Users/a is gone, so the old /Users/a/b cannot be confirmed
      },
      readFile: () => null,
    }
    const memo: DecodeMemo = new Map([['Users-a-b', { path: '/Users/a/b', at: 0 }]])
    expect(decodeProjectDir('Users-a-b', p, memo, () => FOUND_TTL_MS)).toBeNull()
  })

  it('probe-cap exhaustion does not keep the old path either', () => {
    const name = `${Array.from({ length: 13 }, (_, i) => `a${i}`).join('-')}-z`
    const p: Probe = { stat: (x) => (x.includes('z') ? null : 'dir'), readFile: () => null }
    const memo: DecodeMemo = new Map([[name, { path: '/old/place', at: 0 }]])
    expect(decodeProjectDir(name, p, memo, () => FOUND_TTL_MS)).toBeNull()
  })

  it('a first-time decode that hits a probe error stays unknown (null, not memoized)', () => {
    const p: Probe = { stat: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }, readFile: () => null }
    const memo: DecodeMemo = new Map()
    expect(decodeProjectDir('Users-a-b', p, memo, () => 5)).toBeNull()
    expect(memo.size).toBe(0)
  })
})

describe('readCursorTranscripts: unattributed count and the first-query memo', () => {
  it('counts transcripts whose project folder cannot be decoded (window-aware)', async () => {
    const b = transcripts({
      '1777998430938/agent-transcripts/o1/o1.jsonl': userLine('<user_query>x</user_query>'),
      'Users-a-b-c/agent-transcripts/o2/o2.jsonl': userLine('<user_query>y</user_query>'),
    })
    expect((await read(b)).unattributed).toBe(1)
    expect((await read(b, { window: { start: MTIME + 5 * MIN, end: MTIME + 9 * MIN } })).unattributed).toBe(0)
    expect((await read(b, { window: { start: MTIME - MIN, end: MTIME + MIN } })).unattributed).toBe(1)
  })

  it('the first <user_query> of a file is read once per mtime', async () => {
    const b = transcripts({ 'Users-a-b-c/agent-transcripts/o1/o1.jsonl': userLine('<user_query>first title</user_query>') })
    const file = join(b, 'projects', 'Users-a-b-c', 'agent-transcripts', 'o1', 'o1.jsonl')
    const titles = new Map<string, string | null>()
    expect((await read(b, { titleMemo: titles })).sessions[0]!.title).toBe('first title')
    writeFileSync(file, userLine('<user_query>edited title</user_query>'))
    utimesSync(file, MTIME / 1000, MTIME / 1000)
    expect((await read(b, { titleMemo: titles })).sessions[0]!.title).toBe('first title') // same mtime: memoized
    utimesSync(file, (MTIME + MIN) / 1000, (MTIME + MIN) / 1000)
    expect((await read(b, { titleMemo: titles })).sessions[0]!.title).toBe('edited title') // new mtime: re-read
  })
})

describe('readCursorTranscripts', () => {
  it('orphan transcript gives an mtime point', async () => {
    const b = transcripts({ 'Users-a-b-c/agent-transcripts/orph1234/orph1234.jsonl': userLine('<user_query>\nAdd retries\n</user_query>') })
    const r = await read(b)
    expect(r.sessions).toEqual([
      { source: 'cursor', sessionId: 'orph1234', project: { key: '/Users/a/b/c', name: 'c', path: '/Users/a/b/c' }, title: 'Add retries', titleKind: 'first-prompt', points: [MTIME - 40_000] },
    ])
  })

  it('flat <id>.jsonl layout works too and the fallback title uses the last 8 id chars', async () => {
    const b = transcripts({ 'Users-a-b-c/agent-transcripts/11112222-3333-4444-5555-666677778888.jsonl': userLine('no tags here') })
    const r = await read(b)
    expect(r.sessions[0]).toMatchObject({ sessionId: '11112222-3333-4444-5555-666677778888', title: 'Cursor agent 77778888', titleKind: 'fallback' })
  })

  it('known composer skipped', async () => {
    const b = transcripts({ 'Users-a-b-c/agent-transcripts/known1/known1.jsonl': userLine('<user_query>x</user_query>') })
    expect((await read(b, { knownIds: new Set(['known1']) })).sessions).toEqual([])
  })

  it('undecodable dir becomes cursor (no workspace)', async () => {
    const b = transcripts({ '1777998430938/agent-transcripts/o1/o1.jsonl': userLine('<user_query>hello</user_query>') })
    const r = await read(b)
    expect(r.sessions[0]!.project).toEqual({ key: NO_WORKSPACE_KEY, name: 'cursor (no workspace)', path: '' })
  })

  it('long prompt is cut to 80 chars on one line, and only the first user line is used', async () => {
    const long = 'word '.repeat(40)
    const b = transcripts({ 'Users-a-b-c/agent-transcripts/o1/o1.jsonl': [JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }), userLine(`<user_query>${long}\nsecond line</user_query>`), userLine('<user_query>later</user_query>')].join('\n') })
    const t = (await read(b)).sessions[0]!.title
    expect(t.length).toBeLessThanOrEqual(80)
    expect(t.startsWith('word word')).toBe(true)
    expect(t).not.toContain('\n')
  })

  it('old transcripts (mtime before sinceMs) are skipped', async () => {
    const b = transcripts({
      'Users-a-b-c/agent-transcripts/old1/old1.jsonl': { content: userLine('<user_query>o</user_query>'), mtimeMs: MTIME - 600 * MIN },
      'Users-a-b-c/agent-transcripts/new1/new1.jsonl': userLine('<user_query>n</user_query>'),
    })
    expect((await read(b, { sinceMs: MTIME - 60 * MIN })).sessions.map((s) => s.sessionId)).toEqual(['new1'])
  })

  it('excluded project is counted only when the point is inside the window', async () => {
    const b = transcripts({ 'Users-a-b-c/agent-transcripts/o1/o1.jsonl': userLine('<user_query>x</user_query>') })
    const inWin = await read(b, { isExcluded: () => true, window: { start: MTIME - MIN, end: MTIME + MIN } })
    expect(inWin).toMatchObject({ sessions: [], excluded: 1 })
    const outWin = await read(b, { isExcluded: () => true, window: { start: MTIME + 5 * MIN, end: MTIME + 10 * MIN } })
    expect(outWin.excluded).toBe(0)
  })

  it('symlinked transcripts are refused and a missing projects dir is empty', async () => {
    const b = transcripts({ 'Users-a-b-c/agent-transcripts/o1/o1.jsonl': userLine('<user_query>x</user_query>') })
    mkdirSync(join(b, 'projects', 'Users-a-b-c', 'agent-transcripts', 'l1'), { recursive: true })
    symlinkSync(join(b, 'projects', 'Users-a-b-c', 'agent-transcripts', 'o1', 'o1.jsonl'), join(b, 'projects', 'Users-a-b-c', 'agent-transcripts', 'l1', 'l1.jsonl'))
    expect((await read(b)).sessions.map((s) => s.sessionId)).toEqual(['o1'])
    expect(await read(join(base, 'does-not-exist'))).toMatchObject({ sessions: [], excluded: 0 })
  })
})
