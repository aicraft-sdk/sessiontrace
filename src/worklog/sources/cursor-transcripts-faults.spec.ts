import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// fs faults that cannot be produced with real files (EIO, EMFILE on one entry), injected per path.
const faults = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const inject = (p: unknown) => {
    const code = faults.get(String(p))
    if (code) throw Object.assign(new Error(`${code}: injected`), { code })
  }
  return {
    ...actual,
    readdir: ((p: never, ...rest: never[]) => { inject(p); return (actual.readdir as (...a: unknown[]) => unknown)(p, ...rest) }) as typeof actual.readdir,
    lstat: ((p: never, ...rest: never[]) => { inject(p); return (actual.lstat as (...a: unknown[]) => unknown)(p, ...rest) }) as typeof actual.lstat,
  }
})

import { resetFailureLogForTest } from './claude.js'
import { readCursorTranscripts } from './cursor-transcripts.js'

const MTIME = Date.UTC(2026, 8, 30, 9, 7, 40)
const probe = { stat: (p: string) => (p === '/Users' || p === '/Users/a' || p === '/Users/a/b' ? ('dir' as const) : null) }
const resolve = (p: string) => ({ key: p, name: p.split('/').pop() ?? p, path: p })
const userLine = JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>work</user_query>' }] } })

const made: string[] = []
let base: string
beforeEach(() => {
  faults.clear()
  resetFailureLogForTest()
  vi.restoreAllMocks()
  base = mkdtempSync(join(tmpdir(), 'tt-cursor-tr-faults-'))
  made.push(base)
})
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

function transcript(dirName: string, id: string): string {
  const dir = join(base, 'projects', dirName, 'agent-transcripts', id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}.jsonl`)
  writeFileSync(file, userLine + '\n')
  utimesSync(file, MTIME / 1000, MTIME / 1000)
  return file
}
const read = () => readCursorTranscripts({ baseDir: base, sinceMs: 0, knownIds: new Set(), resolve, isExcluded: () => false, probe, memo: new Map() })

describe('cursor transcripts: fs faults skip and count instead of failing the day', () => {
  it('EIO on one transcript lstat is skipped and counted, the others survive', async () => {
    const good = transcript('Users-a-b', 'good')
    const bad = transcript('Users-a-b', 'bad')
    faults.set(bad, 'EIO')
    const r = await read()
    expect(good).toContain('good')
    expect(r.sessions.map((s) => s.sessionId)).toEqual(['good'])
    expect(r.skipped).toBe(1)
  })

  it('EMFILE on a transcripts directory is logged by code (no path), skipped and counted', async () => {
    transcript('Users-a-b', 'good')
    transcript('Users-a', 'other')
    faults.set(join(base, 'projects', 'Users-a', 'agent-transcripts'), 'EMFILE')
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const r = await read()
    expect(r.sessions.map((s) => s.sessionId)).toEqual(['good'])
    expect(r.skipped).toBe(1)
    const logged = err.mock.calls.map((a) => String(a[0])).join('\n')
    expect(logged).toMatch(/EMFILE/)
    expect(logged).not.toContain(base)
  })

  it('EACCES on the projects dir listing gives an empty, uncounted result', async () => {
    transcript('Users-a-b', 'good')
    faults.set(join(base, 'projects'), 'EACCES')
    const r = await read()
    expect(r.sessions).toEqual([])
  })

  it('a non-fs failure (EBADF is a bug, not a property of the data) still propagates', async () => {
    const f = transcript('Users-a-b', 'good')
    faults.set(f, 'EBADF')
    await expect(read()).rejects.toMatchObject({ code: 'EBADF' })
  })
})
