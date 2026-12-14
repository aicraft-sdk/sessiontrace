import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openRawDb } from '../__fixtures__/raw-sqlite.js'
import { createCursorProvider } from './cursor.js'
import { createTaskPacer } from './cursor-task.js'
import { defaultWorkerUrl, isSourceRun, resetSourceWorkerForTesting, WORKER_FILE } from './cursor-worker-locate.js'
import { createWorkerRunner } from './cursor-worker-runner.js'
import type { ParsedProviderCall } from './types.js'

// The real worker file (src/providers/cursor-worker.ts) running in a real worker thread against a real
// node:sqlite fixture. From source the worker entry is bundled once with the same esbuild options as the
// production build (cursor-worker-locate.ts), so this proves the built worker's protocol end to end.

let dir: string
let dbPath: string
const recent = (n: number) => new Date(Date.UTC(2026, 8, 10, 12, 0, n)).toISOString()
const FLOOR = '2026-09-01T00:00:00.000Z'

function bubble(over: Record<string, unknown>): string {
  return JSON.stringify({
    type: 2, conversationId: 'conv-a', createdAt: recent(1), text: 'reply',
    tokenCount: { inputTokens: 1000, outputTokens: 500 }, modelInfo: { modelName: 'claude-sonnet-4-5' }, ...over,
  })
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tt-cursor-real-'))
  dbPath = join(dir, 'state.vscdb')
  const db = openRawDb(dbPath)
  db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  const put = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
  put.run('bubbleId:conv-a:1', bubble({ type: 1, tokenCount: undefined, text: 'how do I fix this?', createdAt: recent(1) }))
  put.run('bubbleId:conv-a:2', bubble({ createdAt: recent(2) }))
  put.run('bubbleId;x', bubble({ conversationId: 'outside-range', createdAt: recent(3) }))
  put.run('agentKv:blob:aaaa', Buffer.from(JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(400) }] })))
  db.close()
})
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

describe('real cursor-worker.ts in a worker thread (from source)', () => {
  it('parses a fixture database and returns plain, structured-clone-safe calls', async () => {
    const runner = createWorkerRunner({ timeoutMs: 60_000 })
    const result = await runner({ kind: 'parse', dbPath, timeFloor: FLOOR })
    expect(result).toMatchObject({ status: 'ok' })
    const calls = (result as { calls: ParsedProviderCall[] }).calls
    expect(calls.map((c) => [c.timestamp, c.sessionId, c.inputTokens, c.outputTokens, c.userMessage, c.costUSD])).toEqual([
      [recent(2), 'conv-a', 1000, 500, 'how do I fix this? reply', 0],
    ])
    for (let i = 0; i < 200 && runner.activeWorkers() > 0; i++) await new Promise((r) => setTimeout(r, 25)) // the thread exits right after it settled
    expect(runner.activeWorkers()).toBe(0)
  }, 70_000)

  it('diagnoses a recognised database, a database without the table, and a missing file', async () => {
    const runner = createWorkerRunner({ timeoutMs: 60_000 })
    expect(await runner({ kind: 'diagnose', dbPath, timeFloor: FLOOR })).toEqual({ status: 'ok', calls: [] })

    const bare = join(dir, 'bare.vscdb')
    openRawDb(bare).close()
    expect(await runner({ kind: 'diagnose', dbPath: bare, timeFloor: FLOOR })).toEqual({ status: 'schema-mismatch' })

    const missing = await runner({ kind: 'diagnose', dbPath: join(dir, 'nope.vscdb'), timeFloor: FLOOR })
    expect(missing.status).toBe('cannot-open')
  }, 70_000)

  it('the provider with its default runner (a worker) yields priced calls and caches them', async () => {
    const cacheDir = join(dir, 'cache')
    const provider = createCursorProvider(dbPath, { cacheDir, now: () => Date.UTC(2026, 9, 3, 12) })
    const seen = new Set<string>()
    const first: ParsedProviderCall[] = []
    for await (const c of provider.createSessionParser({ path: dbPath, project: 'cursor', provider: 'cursor' }, seen).parse()) first.push(c)
    expect(first).toHaveLength(1)
    expect(first[0].costUSD).toBeGreaterThan(0)
    expect(first[0].timestamp).toBe(recent(2)) // a real bubble timestamp, never "now"

    // an unchanged DB is now served from the cache file: a worker that cannot start proves it
    const cached: ParsedProviderCall[] = []
    const provider2 = createCursorProvider(dbPath, { cacheDir, now: () => Date.UTC(2026, 9, 3, 12, 0, 0, 9), runner: async () => { throw new Error('must not run') } })
    for await (const c of provider2.createSessionParser({ path: dbPath, project: 'cursor', provider: 'cursor' }, new Set()).parse()) cached.push(c)
    expect(cached.map((c) => c.deduplicationKey)).toEqual(first.map((c) => c.deduplicationKey))
  }, 70_000)
})

describe('worker location', () => {
  it('recognises a source run by the extension of import.meta.url', () => {
    expect(isSourceRun('file:///repo/src/providers/cursor-worker-locate.ts')).toBe(true)
    expect(isSourceRun('file:///repo/src/x.mts')).toBe(true)
    expect(isSourceRun('file:///opt/tt/cli.js')).toBe(false)
    expect(isSourceRun('file:///opt/tt/cli.mjs')).toBe(false)
  })

  it('resolves cursor-worker.js next to the running bundle (a copied dist keeps working)', async () => {
    const copy = mkdtempSync(join(tmpdir(), 'tt-dist-copy-'))
    try {
      writeFileSync(join(copy, WORKER_FILE), '// worker')
      const url = await defaultWorkerUrl(pathToFileURL(join(copy, 'cli.js')).href)
      expect(url.href).toBe(pathToFileURL(join(copy, WORKER_FILE)).href)
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })

  it('fails with a clear message when the worker file is missing next to the bundle', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'tt-dist-empty-'))
    try {
      await expect(defaultWorkerUrl(pathToFileURL(join(empty, 'cli.js')).href)).rejects.toThrow(/Cursor worker not found next to the CLI/)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})

describe('source build of the worker', () => {
  it('is built once per version of the sources into a reusable directory: a second process-level build reuses it', async () => {
    const first = await defaultWorkerUrl()
    expect(first.pathname).toMatch(/tt-cursor-worker-[0-9a-f]{12}\/cursor-worker\.mjs$/)
    const builtAt = statSync(fileURLToPath(first)).mtimeMs
    resetSourceWorkerForTesting()
    const again = await defaultWorkerUrl()
    expect(again.href).toBe(first.href)
    expect(statSync(fileURLToPath(again)).mtimeMs).toBe(builtAt) // not rebuilt
  })
})

describe('task pacer', () => {
  it('sleeps once the slice is used up, then starts a new slice', async () => {
    let t = 0
    const naps: number[] = []
    const pace = createTaskPacer({ sliceMs: 100, sleepMs: 10, now: () => t, sleep: async (ms) => { naps.push(ms) } })
    t = 50
    await pace()
    expect(naps).toEqual([])
    t = 120
    await pace()
    expect(naps).toEqual([10])
    t = 150
    await pace()
    expect(naps).toEqual([10]) // new slice started at 120
    t = 230
    await pace()
    expect(naps).toEqual([10, 10])
  })
})
