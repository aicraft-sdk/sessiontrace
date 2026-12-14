import { describe, it, expect, vi, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { createSourceCollector } from './service-sources.js'
import { readClaudeFile } from './sources/claude.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import { at, newClaudeDir, writeTranscript } from '../__fixtures__/worklog/claude-gen.js'

// Failed transcript reads: an errno-style failure is a skipped, counted entry (never a 500), a failure of the
// background fill shows up as one general note until a later read succeeds, and a failing file is not re-read on
// every request (it is retried after a back-off).
const made: string[] = []
afterAll(() => { for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true }) })

const WINDOW = { start: new Date(2026, 8, 30).getTime(), end: new Date(2026, 9, 1).getTime() }
const RETRY_MS = 60_000
const errno = (code: string): Error => Object.assign(new Error(code), { code })
const isS1 = (f: string): boolean => f.endsWith('/s1.jsonl')

function setup(failing: { code: string | null; plain?: boolean }, opts: { inlineBudgetMs?: number } = {}) {
  const clock = { t: new Date(2026, 9, 1, 10, 0).getTime() }
  const dir = newClaudeDir(made)
  writeTranscript(dir, '/fx/a', 's1', [at('2026-09-30', 9), at('2026-09-30', 9, 10)])
  writeTranscript(dir, '/fx/b', 's2', [at('2026-09-30', 9, 30)])
  const deps = fixtureDeps({ claudeDir: dir, now: () => clock.t })
  const state = { ...failing }
  const read = vi.fn(async (file: string) => {
    if (isS1(file) && state.code !== null) throw state.plain ? new TypeError('bug') : errno(state.code)
    return readClaudeFile(file)
  })
  const sources = createSourceCollector(deps, { background: false, readClaude: read, ...opts })
  return { sources, read, clock, state }
}

describe('an inline read that fails with an errno-style error', () => {
  it('is skipped and counted, the other transcripts still load, and no request fails', async () => {
    const { sources } = setup({ code: 'EIO' })
    const res = await sources.collect(WINDOW)
    expect(res.sessions.map((s) => s.sessionId)).toEqual(['s2'])
    expect(res.sources.claude.notes?.join(' ')).toContain('1 entry could not be read')
    sources.close()
  })

  it('a non-errno failure is a bug and still propagates', async () => {
    const { sources } = setup({ code: 'x', plain: true })
    await expect(sources.collect(WINDOW)).rejects.toThrow('bug')
    sources.close()
  })

  it('is not retried by every request: one retry after the back-off, which also heals it', async () => {
    const { sources, read, clock, state } = setup({ code: 'EIO' })
    const calls = (): number => read.mock.calls.filter(([f]) => isS1(f)).length
    await sources.collect(WINDOW)
    await sources.collect(WINDOW)
    await sources.collect(WINDOW)
    expect(calls()).toBe(1)
    clock.t += RETRY_MS + 1
    await sources.collect(WINDOW)
    expect(calls()).toBe(2)
    state.code = null
    clock.t += RETRY_MS + 1
    const healed = await sources.collect(WINDOW)
    expect(calls()).toBe(3)
    expect(healed.sessions.map((s) => s.sessionId).sort()).toEqual(['s1', 's2'])
    expect((healed.sources.claude.notes ?? []).join(' ')).not.toContain('could not be read')
    sources.close()
  })
})

describe('a background fill that fails', () => {
  it('is named once in the general notes, not retried per request, and cleared by a later success', async () => {
    const { sources, read, clock, state } = setup({ code: 'EIO' }, { inlineBudgetMs: 0 })
    const calls = (): number => read.mock.calls.filter(([f]) => isS1(f)).length
    await sources.collect(WINDOW)
    await sources.settled()
    const after = await sources.collect(WINDOW)
    expect(after.general).toEqual(['1 transcript(s) could not be read in the background'])
    await sources.settled()
    await sources.collect(WINDOW)
    await sources.settled()
    expect(calls()).toBe(1)
    state.code = null
    clock.t += RETRY_MS + 1
    await sources.collect(WINDOW)
    await sources.settled()
    const healed = await sources.collect(WINDOW)
    expect(healed.general).toEqual([])
    expect(healed.sessions.map((s) => s.sessionId).sort()).toEqual(['s1', 's2'])
    sources.close()
  })
})
