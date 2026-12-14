import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCursorWalDb, type CursorWalDb } from '../__fixtures__/cursor-wal-db.js'
import { inThreadRunner } from '../providers/cursor-runner.js'

// The date-range pre-filter of parseProviderSources used to skip a source whose MAIN file was last modified before the
// range start. Cursor keeps new rows in the -wal file until a checkpoint, so today's usage of an idle-looking main file
// was skipped. The provider is the real one (real registry, real node:sqlite WAL database); only the worker is replaced
// by the in-thread runner. HOME and the cache dir are temp dirs.

const NOW = Date.UTC(2026, 9, 3, 12, 0, 0)
const DAY = 86_400_000
const TODAY = { start: new Date(Date.UTC(2026, 9, 3)), end: new Date(Date.UTC(2026, 9, 3, 23, 59, 59, 999)) }
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR'] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []

let parseProviderSources: typeof import('./providers.js').parseProviderSources
let setCursorRunnerForTesting: typeof import('../providers/cursor-worker-runner.js').setCursorRunnerForTesting

const mkTmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}
const at = (ms: number): Date => new Date(ms)

describe('Cursor pre-filter looks at the -wal file too', () => {
  let wal: CursorWalDb

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env['HOME'] = mkTmp('tt-cursor-mtime-home-')
    process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-cursor-mtime-cache-')
    ;({ parseProviderSources } = await import('./providers.js'))
    ;({ setCursorRunnerForTesting } = await import('../providers/cursor-worker-runner.js'))
  })
  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    for (const d of made) rmSync(d, { recursive: true, force: true })
  })
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    setCursorRunnerForTesting(inThreadRunner)
    wal = createCursorWalDb(mkTmp('tt-cursor-mtime-db-'))
    for (const n of [1, 2]) wal.addUsage(n)
    wal.checkpoint()
    wal.addUsage(3) // lives only in the -wal file
  })
  afterEach(() => {
    wal.close()
    setCursorRunnerForTesting(null)
    vi.useRealTimers()
  })

  const run = async (): Promise<number> => {
    const projects = await parseProviderSources('cursor', [{ path: wal.path, project: 'cursor' }], new Set(), TODAY)
    return projects.reduce((n, p) => n + p.totalApiCalls, 0)
  }

  it('today view includes a Cursor call whose row lives only in the WAL while the main file mtime is yesterday', async () => {
    utimesSync(wal.path, at(NOW - 2 * DAY), at(NOW - 2 * DAY))
    expect(wal.main()?.mtimeMs).toBeLessThan(TODAY.start.getTime())
    expect(wal.wal()?.mtimeMs).toBeGreaterThanOrEqual(TODAY.start.getTime())
    expect(await run()).toBe(3)
  })

  it('a database whose main file and -wal are both older than the range start is still skipped', async () => {
    utimesSync(wal.path, at(NOW - 2 * DAY), at(NOW - 2 * DAY))
    utimesSync(`${wal.path}-wal`, at(NOW - 2 * DAY), at(NOW - 2 * DAY))
    expect(await run()).toBe(0)
  })

  it('a database without a -wal file is judged by its main file alone', async () => {
    wal.close() // the last connection closing checkpoints and deletes the -wal
    expect(wal.wal()).toBeNull()
    utimesSync(wal.path, at(NOW - 2 * DAY), at(NOW - 2 * DAY))
    expect(await run()).toBe(0)
    utimesSync(wal.path, at(NOW), at(NOW))
    expect(await run()).toBe(3)
  })

  it('a -wal that cannot be examined (stat fails with ELOOP) means the source is read, not skipped', async () => {
    const stub = join(mkTmp('tt-cursor-mtime-loop-'), 'state.vscdb')
    writeFileSync(stub, 'not a real database; the runner is a fake')
    utimesSync(stub, at(NOW - 2 * DAY), at(NOW - 2 * DAY))
    symlinkSync(`${stub}-wal`, `${stub}-wal`) // a self-referencing link: stat fails with ELOOP, not ENOENT
    let runs = 0
    setCursorRunnerForTesting(async () => {
      runs++
      return { status: 'ok', calls: [{
        provider: 'cursor', model: 'claude-sonnet-4-5', inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 0, tools: [],
        bashCommands: [], timestamp: '2026-10-03T10:00:00.000Z', speed: 'standard', deduplicationKey: 'k-loop', userMessage: 'q', sessionId: 's-loop',
      }] }
    })
    const projects = await parseProviderSources('cursor', [{ path: stub, project: 'cursor' }], new Set(), TODAY)
    expect(runs).toBe(1)
    expect(projects.reduce((n, p) => n + p.totalApiCalls, 0)).toBe(1)
  })
})
