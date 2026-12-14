import { describe, it, expect, afterAll, afterEach, vi } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureDeps, FIXTURE_CLAUDE_DIR } from '../__fixtures__/worklog/fixture-deps.js'
import type { WorklogDeps } from './deps.js'
import { createSourceCollector, INDEX_FILE, type SourceCollector } from './service-sources.js'

// Index cache faults surface once as general diagnostics (not on a source), never fail a request.
const DAY = { start: new Date(2026, 8, 30).getTime(), end: new Date(2026, 9, 1).getTime() }
const made: string[] = []
const collectors: SourceCollector[] = []
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })
afterEach(async () => { await Promise.all(collectors.splice(0).map((c) => c.settled())) })

function make(cacheDir: string, extra: Partial<WorklogDeps> = {}): SourceCollector {
  const c = createSourceCollector(fixtureDeps({ cacheDir, ...extra }), { background: false })
  collectors.push(c)
  return c
}
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'tt-ss-idx-')); made.push(d); return d }
const transcripts = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith('.jsonl'))

describe('service-sources: index file versioning', () => {
  it('writes worklog-index-v2.json and leaves an old v1 file alone', async () => {
    const dir = tmp()
    const old = join(dir, 'worklog-index-v1.json')
    writeFileSync(old, '{"version":1,"claude":{},"cursor":{}}')
    expect(INDEX_FILE).toBe('worklog-index-v2.json')
    const c = make(dir)
    await c.collect(DAY)
    c.flush()
    expect(JSON.parse(readFileSync(join(dir, INDEX_FILE), 'utf8')).version).toBe(2)
    expect(readFileSync(old, 'utf8')).toBe('{"version":1,"claude":{},"cursor":{}}')
  })
})

// M5 changed where these notes live: from the first available source's notes to the top-level `general` list
// (the two original assertions below were moved accordingly; the behavior they protect is unchanged).
describe('service-sources: index cache faults surface in diagnostics', () => {
  it('an index path that is a directory is noted, the day still collects', async () => {
    const dir = tmp()
    mkdirSync(join(dir, INDEX_FILE))
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const r = await make(dir).collect(DAY)
    err.mockRestore()
    expect(r.sessions).toHaveLength(2)
    expect(r.general).toContain('index cache could not be read (EISDIR); rebuilding it')
  })

  it('a save failure is noted once in the diagnostics and logged once', async () => {
    const blocker = join(tmp(), 'file')
    writeFileSync(blocker, 'not a directory')
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const c = make(blocker)
    await c.collect(DAY)
    c.flush()
    const r = await c.collect(DAY)
    c.flush()
    const saveLogs = err.mock.calls.filter((a) => String(a[0]).includes('index cache could not be saved'))
    err.mockRestore()
    expect(saveLogs).toHaveLength(1)
    expect(r.general.filter((n) => /index cache could not be saved \((ENOTDIR|EEXIST)\)/.test(n))).toHaveLength(1)
  })
})

describe('service-sources: cache-level notes are general diagnostics', () => {
  it('surface even when no source is available, and never ride on a source', async () => {
    const dir = tmp()
    mkdirSync(join(dir, INDEX_FILE))
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const r = await make(dir, { claudeDir: join(tmp(), 'nothing') }).collect(DAY)
    err.mockRestore()
    expect(r.sources.claude.found).toBe(false)
    expect(r.sources.cursor.found).toBe(false)
    expect(r.general).toEqual(['index cache could not be read (EISDIR); rebuilding it'])
    expect(r.sources.claude.notes).toBeUndefined()
    expect(r.sources.cursor.notes).toBeUndefined()
  })

  it('a save failure note clears after a later successful save, and a new failure logs again', async () => {
    const claudeDir = tmp()
    cpSync(FIXTURE_CLAUDE_DIR, claudeDir, { recursive: true })
    const cacheDir = join(tmp(), 'cache')
    writeFileSync(cacheDir, 'not a directory') // saveIndex cannot create the directory under a file
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let clock = fixtureDeps().now()
    const c = make(cacheDir, { claudeDir, now: () => clock })
    await c.collect(DAY)
    c.flush()
    expect((await c.collect(DAY)).general.join(' ')).toMatch(/could not be saved/)
    rmSync(cacheDir)
    c.flush() // the directory can be created now: the data kept in memory is saved
    expect((await c.collect(DAY)).general).toEqual([])
    expect(JSON.parse(readFileSync(join(cacheDir, INDEX_FILE), 'utf8')).version).toBe(2)
    // Break it again and dirty the index with a changed transcript: logged and noted anew.
    rmSync(cacheDir, { recursive: true, force: true })
    writeFileSync(cacheDir, 'not a directory')
    const projDir = join(claudeDir, 'projects', '-fx-proj-a')
    const t = new Date(2026, 8, 30, 20, 0)
    utimesSync(join(projDir, transcripts(projDir)[0]!), t, t)
    clock += 10 * 60_000 // past the transcript list TTL
    await c.collect(DAY)
    c.flush()
    const saveLogs = err.mock.calls.filter((a) => String(a[0]).includes('index cache could not be saved'))
    err.mockRestore()
    expect(saveLogs).toHaveLength(2)
    expect((await c.collect(DAY)).general.join(' ')).toMatch(/could not be saved/)
  })

  it('a load note clears once the rebuilt index is saved', async () => {
    const dir = tmp()
    mkdirSync(join(dir, INDEX_FILE)) // unreadable (EISDIR) and unwritable as a file
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const c = make(dir)
    expect((await c.collect(DAY)).general).toEqual(['index cache could not be read (EISDIR); rebuilding it'])
    rmSync(join(dir, INDEX_FILE), { recursive: true })
    c.flush()
    err.mockRestore()
    expect((await c.collect(DAY)).general).toEqual([])
  })
})
