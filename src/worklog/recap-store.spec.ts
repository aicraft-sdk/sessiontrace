import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RECAP_STORE_FILE, createRecapStore } from './recap-store.js'
import { createRecapQueue } from './recap-queue.js'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tt-recap-store-'))
  made.push(d)
  return d
}

describe('recap store', () => {
  it('persists entries atomically with mode 0600 and reads them back in a new instance', () => {
    const dir = join(tmp(), 'cache')
    const file = join(dir, RECAP_STORE_FILE)
    expect(RECAP_STORE_FILE).toBe('worklog-recaps-v1.json')
    const a = createRecapStore(file)
    a.set('2026-09-30|/p', { signature: 's1', cli: 'claude', text: 'Did a thing.' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual([RECAP_STORE_FILE])
    const b = createRecapStore(file)
    expect(b.get('2026-09-30|/p')).toEqual({ signature: 's1', cli: 'claude', text: 'Did a thing.' })
    expect(b.get('missing')).toBeUndefined()
  })

  it('corrupt store file rebuilt', () => {
    const dir = tmp()
    const file = join(dir, RECAP_STORE_FILE)
    writeFileSync(file, '{not json')
    const s = createRecapStore(file)
    expect(s.get('k')).toBeUndefined()
    s.set('k', { signature: 's', cli: 'cursor-agent', failedAt: 5, reason: 'x' })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, entries: { k: { signature: 's', cli: 'cursor-agent', failedAt: 5, reason: 'x' } } })
  })

  it('wrong shapes and invalid entries are dropped, valid ones kept', () => {
    const dir = tmp()
    const file = join(dir, RECAP_STORE_FILE)
    writeFileSync(file, JSON.stringify({ version: 1, entries: { good: { signature: 's', cli: 'claude', text: 't' }, bad1: { signature: 5 }, bad2: 'x', bad3: { signature: 's', cli: 'bash', text: 't' } } }))
    const s = createRecapStore(file)
    expect(s.get('good')).toEqual({ signature: 's', cli: 'claude', text: 't' })
    expect(s.get('bad1')).toBeUndefined()
    expect(s.get('bad2')).toBeUndefined()
    expect(s.get('bad3')).toBeUndefined()
    writeFileSync(file, JSON.stringify([1, 2]))
    expect(createRecapStore(file).get('good')).toBeUndefined()
    writeFileSync(file, JSON.stringify({ version: 2, entries: { good: { signature: 's', cli: 'claude', text: 't' } } }))
    expect(createRecapStore(file).get('good')).toBeUndefined()
  })

  it('a store file that cannot be written never throws (the recap stays in memory)', () => {
    const dir = tmp()
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'a file where a directory is needed')
    const s = createRecapStore(join(blocker, RECAP_STORE_FILE))
    expect(() => s.set('k', { signature: 's', cli: 'claude', text: 't' })).not.toThrow()
    expect(s.get('k')).toEqual({ signature: 's', cli: 'claude', text: 't' })
    expect(existsSync(join(dir, RECAP_STORE_FILE))).toBe(false)
  })

  it('a directory in place of the file reads as empty', () => {
    const dir = tmp()
    mkdirSync(join(dir, RECAP_STORE_FILE))
    expect(createRecapStore(join(dir, RECAP_STORE_FILE)).get('k')).toBeUndefined()
  })

  it('keeps at most 500 entries, dropping the oldest dates first', () => {
    const s = createRecapStore(join(tmp(), RECAP_STORE_FILE))
    for (let i = 0; i < 520; i++) s.set(`2026-01-01|/p${String(i).padStart(3, '0')}`, { signature: 's', cli: 'claude', text: 't' })
    s.set('2026-09-30|/new', { signature: 's', cli: 'claude', text: 't' })
    expect(s.get('2026-09-30|/new')).toBeDefined()
    expect(s.size()).toBe(500)
  })

  it('eviction never deletes the entry just inserted, even when it sorts before every other key', () => {
    const s = createRecapStore(join(tmp(), RECAP_STORE_FILE))
    for (let i = 0; i < 500; i++) s.set(`2026-10-02|/p${String(i).padStart(3, '0')}`, { signature: 's', cli: 'claude', text: 't' })
    const failed = { signature: 's', cli: 'claude' as const, failedAt: 1000, reason: 'recap CLI failed' }
    s.set('2026-09-01|/d', failed)
    expect(s.get('2026-09-01|/d')).toEqual(failed)
    expect(s.size()).toBe(500)
    // The oldest inserted entry made room.
    expect(s.get('2026-10-02|/p000')).toBeUndefined()
  })

  it('a re-set key counts as the most recent, so it is evicted last', () => {
    const s = createRecapStore(join(tmp(), RECAP_STORE_FILE))
    for (let i = 0; i < 500; i++) s.set(`k${String(i).padStart(3, '0')}`, { signature: 's', cli: 'claude', text: 't' })
    s.set('k000', { signature: 's2', cli: 'claude', text: 'again' })
    s.set('new', { signature: 's', cli: 'claude', text: 't' })
    expect(s.get('k000')).toBeDefined()
    expect(s.get('k001')).toBeUndefined()
  })

  it('a read that fails with a non-ENOENT, non-E* code (ERR_FS_FILE_TOO_LARGE style) is a miss and is reported, never thrown', () => {
    const dir = tmp()
    const file = join(dir, RECAP_STORE_FILE)
    writeFileSync(file, '{}')
    const errors: unknown[] = []
    const err = Object.assign(new RangeError('too large'), { code: 'ERR_FS_FILE_TOO_LARGE' })
    const s = createRecapStore(file, { onError: (e) => errors.push(e), fs: { readFileSync: () => { throw err } } })
    expect(s.get('k')).toBeUndefined()
    expect(errors).toEqual([err])
    s.set('k', { signature: 's', cli: 'claude', text: 't' })
    expect(s.get('k')).toMatchObject({ text: 't' })
  })

  it('a write that fails with any code is reported and the entry stays in memory', () => {
    const file = join(tmp(), RECAP_STORE_FILE)
    const errors: unknown[] = []
    const err = Object.assign(new Error('weird'), { code: 'ERR_SOMETHING' })
    const s = createRecapStore(file, { onError: (e) => errors.push(e), fs: { writeFileSync: () => { throw err } } })
    expect(() => s.set('k', { signature: 's', cli: 'claude', text: 't' })).not.toThrow()
    expect(errors).toEqual([err])
    expect(s.get('k')).toMatchObject({ text: 't' })
  })
})

describe('recap queue', () => {
  const deferred = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve!: () => void
    const promise = new Promise<void>((r) => { resolve = r })
    return { promise, resolve }
  }

  it('queue concurrency 1 and single flight', async () => {
    const q = createRecapQueue({ now: () => 0 })
    let running = 0
    let maxRunning = 0
    const gates = [deferred(), deferred()]
    const ran: string[] = []
    const job = (name: string, gate: { promise: Promise<void> }) => async (): Promise<void> => {
      running++
      maxRunning = Math.max(maxRunning, running)
      ran.push(name)
      await gate.promise
      running--
    }
    expect(q.enqueue('a', job('a', gates[0]!))).toBe('queued')
    expect(q.enqueue('a', job('a-again', gates[0]!))).toBe('inflight')
    expect(q.enqueue('b', job('b', gates[1]!))).toBe('queued')
    expect(q.enqueue('b', job('b-again', gates[1]!))).toBe('inflight')
    await new Promise((r) => setImmediate(r))
    expect(ran).toEqual(['a'])
    gates[0]!.resolve()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    expect(ran).toEqual(['a', 'b'])
    gates[1]!.resolve()
    await q.idle()
    expect(maxRunning).toBe(1)
    expect(ran).toEqual(['a', 'b'])
    // A key that finished can be queued again.
    expect(q.enqueue('a', async () => { ran.push('a2') })).toBe('queued')
    await q.idle()
    expect(ran).toEqual(['a', 'b', 'a2'])
  })

  it('a job queued while another is running waits for it', async () => {
    const q = createRecapQueue({ now: () => 0 })
    const gate = deferred()
    const ran: string[] = []
    q.enqueue('a', async () => { ran.push('a'); await gate.promise })
    await new Promise((r) => setImmediate(r))
    expect(q.enqueue('b', async () => { ran.push('b') })).toBe('queued')
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    expect(ran).toEqual(['a'])
    gate.resolve()
    await q.idle()
    expect(ran).toEqual(['a', 'b'])
  })

  it('a flood of distinct keys starts at most 20 runs per hour and never more than one at a time', async () => {
    let t = 0
    const q = createRecapQueue({ now: () => t })
    let running = 0
    let maxRunning = 0
    let started = 0
    const job = async (): Promise<void> => {
      running++
      started++
      maxRunning = Math.max(maxRunning, running)
      await new Promise((r) => setImmediate(r))
      running--
    }
    const verdicts = Array.from({ length: 100 }, (_, i) => q.enqueue(`k${i}`, job))
    await q.idle()
    expect(verdicts.filter((v) => v === 'queued')).toHaveLength(20)
    expect(verdicts.filter((v) => v === 'capped')).toHaveLength(80)
    expect(started).toBe(20)
    expect(maxRunning).toBe(1)
    // Still inside the hour: refused. After the hour: allowed again.
    t = 59 * 60_000
    expect(q.enqueue('later', job)).toBe('capped')
    t = 61 * 60_000
    expect(q.enqueue('later', job)).toBe('queued')
    await q.idle()
    expect(started).toBe(21)
  })

  it('a job that throws does not stop the queue or leave its key stuck', async () => {
    const q = createRecapQueue({ now: () => 0 })
    const ran: string[] = []
    q.enqueue('a', async () => { throw new Error('boom') })
    q.enqueue('b', async () => { ran.push('b') })
    await q.idle()
    expect(ran).toEqual(['b'])
    expect(q.enqueue('a', async () => { ran.push('a2') })).toBe('queued')
    await q.idle()
    expect(ran).toEqual(['b', 'a2'])
  })

  it('close drops queued jobs, aborts the running one and refuses new work', async () => {
    const q = createRecapQueue({ now: () => 0 })
    const ran: string[] = []
    let aborted = false
    q.enqueue('a', (signal) => new Promise<void>((resolve) => {
      ran.push('a')
      signal.addEventListener('abort', () => { aborted = true; resolve() })
    }))
    q.enqueue('b', async () => { ran.push('b') })
    await new Promise((r) => setImmediate(r))
    q.close()
    await q.idle()
    expect(aborted).toBe(true)
    expect(ran).toEqual(['a'])
    expect(q.enqueue('c', async () => { ran.push('c') })).toBe('closed')
    await q.idle()
    expect(ran).toEqual(['a'])
  })
})
