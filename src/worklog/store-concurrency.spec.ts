import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readLog } from './store.js'

// PP-5: N concurrent writers x M events, as separate OS processes, leave exactly
// N x M intact lines with unique ids and no reader problems.

const HERE = fileURLToPath(new URL('.', import.meta.url))
const WORKER = resolve(HERE, '..', '__fixtures__', 'worklog', 'append-worker.mjs')
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
const SUPPORTS_STRIP_TYPES = major > 22 || (major === 22 && minor >= 6)

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

const COUNTER_WORKER = resolve(HERE, '..', '__fixtures__', 'worklog', 'counter-worker.mjs')

function runWorker(store: string, index: number, count: number, script = WORKER, extra: string[] = []): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const args = script === WORKER ? [store, String(index), String(count)] : [store, String(count), ...extra]
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => resolveRun({ code, stderr }))
  })
}

describe('store concurrency (PP-5)', () => {
  it.skipIf(!SUPPORTS_STRIP_TYPES)('8 processes x 25 appends leave 200 intact events with unique ids', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-store-conc-'))
    made.push(dir)
    const store = join(dir, 'events.jsonl')
    expect(existsSync(WORKER)).toBe(true)
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => runWorker(store, i, 25)))
    expect(results.map((r) => r.stderr.trim())).toEqual(Array(8).fill(''))
    expect(results.map((r) => r.code)).toEqual(Array(8).fill(0))
    const { events, problems, truncatedTail } = await readLog(store)
    expect(events).toHaveLength(200)
    expect(new Set(events.map((e) => e.id)).size).toBe(200)
    expect(problems).toEqual([])
    expect(truncatedTail).toBe(false)
    for (let i = 0; i < 8; i++) expect(events.filter((e) => e.taskID === `task_worker${i}`)).toHaveLength(25)
    expect(existsSync(`${store}.lock`)).toBe(false)
  }, 120_000)

  it.skipIf(!SUPPORTS_STRIP_TYPES)('mutual exclusion: 6 processes x 15 read-modify-write rounds lose no update under the lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-store-excl-'))
    made.push(dir)
    const counter = join(dir, 'counter.txt')
    writeFileSync(counter, '0')
    const results = await Promise.all(Array.from({ length: 6 }, () => runWorker(counter, 0, 15, COUNTER_WORKER)))
    expect(results.map((r) => r.stderr.trim())).toEqual(Array(6).fill(''))
    expect(results.map((r) => r.code)).toEqual(Array(6).fill(0))
    expect(readFileSync(counter, 'utf8')).toBe('90')
  }, 120_000)

  it.skipIf(!SUPPORTS_STRIP_TYPES)('negative control: the same probe without the lock does lose updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-store-excl-ctl-'))
    made.push(dir)
    const counter = join(dir, 'counter.txt')
    writeFileSync(counter, '0')
    await Promise.all(Array.from({ length: 6 }, () => runWorker(counter, 0, 15, COUNTER_WORKER, ['nolock'])))
    expect(Number(readFileSync(counter, 'utf8'))).toBeLessThan(90)
  }, 120_000)
})
