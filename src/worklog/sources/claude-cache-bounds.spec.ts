import { describe, it, expect, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { createClaudeCache, readClaudeSessions, MAX_CACHED_LISTS } from './claude.js'
import { refFor } from '../project-root.js'
import { newClaudeDir, writeTranscript, at } from '../../__fixtures__/worklog/claude-gen.js'

// A long-lived server must not grow without bound: one directory listing per distinct window start, and
// every rewritten (or deleted) transcript version, used to stay in memory forever.
const made: string[] = []
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

const read = (dir: string, cache: ReturnType<typeof createClaudeCache>, sinceMs: number, now: number) =>
  readClaudeSessions({ projectsDir: join(dir, 'projects'), sinceMs, resolve: (p) => refFor(p), isExcluded: () => false, cache, now: () => now })

describe('claude cache bounds', () => {
  it('keeps at most MAX_CACHED_LISTS directory listings over 50 distinct window starts', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/fx/a', 's1', [at('2026-09-30', 9)])
    const cache = createClaudeCache()
    let now = 1_000_000
    for (let i = 0; i < 50; i++) {
      await read(dir, cache, i, now)
      now += 1
    }
    expect(MAX_CACHED_LISTS).toBe(8)
    expect(cache.lists.size).toBe(8)
    // The most recently used window survives.
    expect([...cache.lists.keys()]).toContain(49)
  })

  it('drops superseded versions of a rewritten transcript', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/fx/a', 's1', [at('2026-09-30', 9)])
    const cache = createClaudeCache()
    let now = 1_000_000
    for (let i = 0; i < 20; i++) {
      writeTranscript(dir, '/fx/a', 's1', [at('2026-09-30', 9), at('2026-09-30', 10, i)])
      now += 10_000 // past the listing TTL
      await read(dir, cache, 0, now)
    }
    expect(cache.summaries.size).toBe(1)
  })

  it('drops the summary of a transcript that was deleted', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/fx/a', 's1', [at('2026-09-30', 9)])
    writeTranscript(dir, '/fx/b', 's2', [at('2026-09-30', 9)])
    const cache = createClaudeCache()
    await read(dir, cache, 0, 1_000_000)
    expect(cache.summaries.size).toBe(2)
    rmSync(join(dir, 'projects', '-fx-b'), { recursive: true, force: true })
    await read(dir, cache, 0, 1_020_000)
    expect(cache.summaries.size).toBe(1)
  })

  it('keeps the summaries of files that are merely older than a narrower window', async () => {
    const dir = newClaudeDir(made)
    writeTranscript(dir, '/fx/old', 'old', [at('2026-08-01', 9)])
    writeTranscript(dir, '/fx/new', 'new', [at('2026-09-30', 9)])
    const cache = createClaudeCache()
    await read(dir, cache, 0, 1_000_000)
    await read(dir, cache, at('2026-09-29', 0), 1_020_000)
    expect(cache.summaries.size).toBe(2)
  })
})
