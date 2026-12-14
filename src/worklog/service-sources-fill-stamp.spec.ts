import { describe, it, expect, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { createSourceCollector } from './service-sources.js'
import { readClaudeFile } from './sources/claude.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// A partial page must be able to notice that the background fill finished: the status stamp includes the reader's
// backlog and a fill counter, so "done" after the fill never equals the "done" seen before the request.
afterAll(() => { for (const d of fixtureTmpRoots) rmSync(d, { recursive: true, force: true }) })

describe('status stamp and the transcript fill', () => {
  it('changes when the fill that a partial request queued has finished', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => { release = r })
    const deps = fixtureDeps()
    const sources = createSourceCollector(deps, { background: false, inlineBudgetMs: 0, readClaude: async (f) => { await gate; return readClaudeFile(f) } })
    // Settle the Cursor-not-found state first (a collect that lists no transcripts queues no fill), so only the fill moves the stamp.
    await sources.collect({ start: new Date(2100, 0, 1).getTime(), end: new Date(2100, 0, 2).getTime() })
    await sources.status()
    const before = (await sources.status()).stamp
    const window = { start: new Date(2026, 8, 30).getTime(), end: new Date(2026, 9, 1).getTime() }
    expect((await sources.collect(window)).partial).toBe(true)
    const during = (await sources.status()).stamp
    expect(during).not.toBe(before)
    release()
    await sources.settled()
    const after = (await sources.status()).stamp
    expect(after).not.toBe(during)
    expect(after).not.toBe(before)
    // Quiet again: nothing else moves the stamp.
    expect((await sources.status()).stamp).toBe(after)
    sources.close()
  })
})
