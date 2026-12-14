import { describe, it, expect, afterAll, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyIndex, INDEX_VERSION, loadIndex, saveIndex, type IndexData } from './index-cache.js'
import type { FileSummary } from './sources/claude.js'

const root = mkdtempSync(join(tmpdir(), 'tt-index-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const fresh = () => join(root, `d${n++}`, 'worklog-index-v1.json')

const summary: FileSummary = {
  sessionId: 's1', isSidechain: false, aiTitle: 'Fix login', firstPrompt: 'hello',
  cwdPoints: new Map([['/fx/proj-a', [60_000, 120_000]], ['', [180_000]]]),
  skippedLongLines: 1, malformedLines: 2, unreadable: 0, broken: 0,
}

function sample(): IndexData {
  const idx = emptyIndex()
  idx.claude['/c/a.jsonl'] = { size: 10, mtimeMs: 20, summary }
  idx.cursor['comp-1'] = { lastUpdatedAt: 5, points: [60_000], title: 'T', titleKind: 'composer-name', fsPath: '/fx/proj-a', subagent: false, parentId: '' }
  return idx
}

describe('index cache', () => {
  it('round-trips Claude summaries (Map points) and Cursor entries', () => {
    const p = fresh()
    saveIndex(p, sample())
    const back = loadIndex(p)
    expect(back.version).toBe(INDEX_VERSION)
    expect(back.claude['/c/a.jsonl']).toEqual({ size: 10, mtimeMs: 20, summary })
    expect(back.cursor['comp-1']).toEqual(sample().cursor['comp-1'])
  })

  it('writes atomically (no tmp left behind) with owner-only permissions', () => {
    const p = fresh()
    saveIndex(p, sample())
    saveIndex(p, sample())
    expect(readdirSync(join(p, '..'))).toEqual(['worklog-index-v1.json'])
    expect(statSync(p).mode & 0o777).toBe(0o600)
  })

  it('missing file gives an empty index silently', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(loadIndex(fresh())).toEqual(emptyIndex())
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('corrupt cache recovers with one warning', () => {
    const p = fresh()
    saveIndex(p, sample())
    writeFileSync(p, '{"version": 1, "claude": {')
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(loadIndex(p)).toEqual(emptyIndex())
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('version bump invalidates with one warning', () => {
    const p = fresh()
    saveIndex(p, sample())
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    writeFileSync(p, JSON.stringify({ ...raw, version: INDEX_VERSION + 1 }))
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(loadIndex(p)).toEqual(emptyIndex())
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('is version 2: a version 1 file (written before trackingAbsent entries) is rebuilt, not trusted', () => {
    expect(INDEX_VERSION).toBe(2)
    const p = fresh()
    saveIndex(p, sample())
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    writeFileSync(p, JSON.stringify({ ...raw, version: 1 }))
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(loadIndex(p)).toEqual(emptyIndex())
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('drops malformed entries but keeps valid ones', () => {
    const p = fresh()
    saveIndex(p, sample())
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    raw.claude['/c/bad.jsonl'] = { size: 'x', mtimeMs: 1, summary: { cwdPoints: 'nope' } }
    raw.cursor['bad'] = { lastUpdatedAt: 'x' }
    writeFileSync(p, JSON.stringify(raw))
    const back = loadIndex(p)
    expect(Object.keys(back.claude)).toEqual(['/c/a.jsonl'])
    expect(Object.keys(back.cursor)).toEqual(['comp-1'])
  })

  it('stores no private text beyond titles and paths', () => {
    const p = fresh()
    saveIndex(p, sample())
    expect(Object.keys(JSON.parse(readFileSync(p, 'utf8')))).toEqual(['version', 'claude', 'cursor'])
  })

  it('an index path that is a directory (EISDIR) is a warned, noted empty index, never a throw', () => {
    const p = fresh()
    mkdirSync(p, { recursive: true })
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    const notes: string[] = []
    expect(loadIndex(p, (n) => notes.push(n))).toEqual(emptyIndex())
    expect(warn).toHaveBeenCalledTimes(1)
    expect(notes).toEqual(['index cache could not be read (EISDIR); rebuilding it'])
    warn.mockRestore()
  })

  it.skipIf(process.getuid?.() === 0)('an unreadable index file (EACCES) is a warned, noted empty index', () => {
    const p = fresh()
    saveIndex(p, sample())
    chmodSync(p, 0o000)
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    const notes: string[] = []
    try {
      expect(loadIndex(p, (n) => notes.push(n))).toEqual(emptyIndex())
    } finally {
      chmodSync(p, 0o600)
      warn.mockRestore()
    }
    expect(notes).toEqual(['index cache could not be read (EACCES); rebuilding it'])
  })

  it('a non-errno failure while reading still propagates', () => {
    expect(() => loadIndex('\0bad')).toThrow()
  })

  it('a failed write or rename leaves no tmp file behind', () => {
    const p = fresh()
    mkdirSync(p, { recursive: true }) // renaming a file onto a directory fails
    expect(() => saveIndex(p, sample())).toThrow()
    expect(readdirSync(join(p, '..')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})
