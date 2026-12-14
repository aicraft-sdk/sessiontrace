import { describe, it, expect, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureDeps } from '../__fixtures__/worklog/fixture-deps.js'
import { INDEX_VERSION, loadIndex } from './index-cache.js'
import { createSourceCollector, INDEX_FILE } from './service-sources.js'

// Carry-in 4: a corrupt or foreign-version index is not only a stderr line; the
// day payload's general diagnostics name it, so the Data notes show it.
const DAY = { start: new Date(2026, 8, 30).getTime(), end: new Date(2026, 9, 1).getTime() }
const made: string[] = []
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'tt-ss-corrupt-')); made.push(d); return d }

describe('index cache rebuilds are announced', () => {
  it('loadIndex tells onNote about a corrupt file and about another version', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const dir = tmp()
    const p = join(dir, 'i.json')
    const notes: string[] = []
    writeFileSync(p, '{"version": 2, "claude": {')
    loadIndex(p, (n) => notes.push(n))
    writeFileSync(p, JSON.stringify({ version: INDEX_VERSION + 1, claude: {}, cursor: {} }))
    loadIndex(p, (n) => notes.push(n))
    err.mockRestore()
    expect(notes).toEqual(['index cache is corrupt; rebuilding it', 'index cache is from another version; rebuilding it'])
  })

  it('a corrupt index file shows up in the collector general notes, not on a source', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const dir = tmp()
    writeFileSync(join(dir, INDEX_FILE), 'not json at all')
    const c = createSourceCollector(fixtureDeps({ cacheDir: dir }), { background: false })
    const r = await c.collect(DAY)
    err.mockRestore()
    expect(r.general).toEqual(['index cache is corrupt; rebuilding it'])
    expect(r.sources.claude.notes ?? []).not.toContain('index cache is corrupt; rebuilding it')
    await c.settled()
    c.close()
  })

  it('the note survives a successful save that happens before any request has read it', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const dir = tmp()
    writeFileSync(join(dir, INDEX_FILE), 'not json at all')
    const c = createSourceCollector(fixtureDeps({ cacheDir: dir }), { retryDelaysMs: [] })
    // The warm-up (started by status) loads the corrupt index, rebuilds it and saves it before any day was requested.
    await c.status()
    await c.settled()
    c.flush()
    const first = await c.collect(DAY)
    expect(first.general).toEqual(['index cache is corrupt; rebuilding it'])
    err.mockRestore()
    c.close()
  })
})
