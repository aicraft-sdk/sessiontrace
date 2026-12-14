import { describe, it, expect, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LockTimeoutError, LogTooLargeError, MAX_RMW_BYTES, lockedAppendIf, lockedAppendLine, tryReclaim, withStoreLock } from './store-protocol.js'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function storeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-store-proto-'))
  made.push(dir)
  return join(dir, 'worklog', 'events.jsonl')
}

function lines(file: string): string[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean)
}

function precreateLock(file: string, marker: object | null): string {
  const lock = `${file}.lock`
  mkdirSync(join(file, '..'), { recursive: true })
  mkdirSync(lock)
  if (marker) writeFileSync(join(lock, 'info.json'), JSON.stringify(marker))
  return lock
}

describe('store-protocol', () => {
  it('appends one line', async () => {
    const file = storeFile()
    await lockedAppendLine(file, '{"a":1}')
    expect(readFileSync(file, 'utf8')).toBe('{"a":1}\n')
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('creates the store dir 0700 and the file 0600', async () => {
    const file = storeFile()
    await lockedAppendLine(file, '{"a":1}')
    expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('tightens a pre-existing world-readable file to 0600', async () => {
    const file = storeFile()
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '{"old":1}\n', { mode: 0o644 })
    await lockedAppendLine(file, '{"a":1}')
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('refuses a line with an embedded newline and one over the size cap, writing nothing', async () => {
    const file = storeFile()
    await expect(lockedAppendLine(file, '{"a":\n1}')).rejects.toThrow(/newline/)
    await expect(lockedAppendLine(file, 'x'.repeat(20_000))).rejects.toThrow(/too long/)
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('a partial last line left by a crashed writer is closed off, not glued to the next event', async () => {
    const file = storeFile()
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '{"ok":1}\n{"half":')
    await lockedAppendLine(file, '{"next":2}')
    expect(readFileSync(file, 'utf8')).toBe('{"ok":1}\n{"half":\n{"next":2}\n')
  })

  it('stale dead-pid lock reclaimed', async () => {
    const file = storeFile()
    precreateLock(file, { pid: 999999, hostname: hostname(), createdAt: new Date().toISOString() })
    await lockedAppendLine(file, '{"a":1}')
    expect(lines(file)).toEqual(['{"a":1}'])
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('markerless lock older than staleMarkerlessMs reclaimed', async () => {
    const file = storeFile()
    const lock = precreateLock(file, null)
    const past = new Date(Date.now() - 20_000)
    utimesSync(lock, past, past)
    await lockedAppendLine(file, '{"a":1}')
    expect(lines(file)).toEqual(['{"a":1}'])
  })

  it('markerless fresh lock is waited on, not reclaimed', async () => {
    const file = storeFile()
    const lock = precreateLock(file, null)
    await expect(lockedAppendLine(file, '{"a":1}', { timeoutMs: 200 })).rejects.toThrow(/no marker/)
    expect(existsSync(lock)).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('concurrent reclaimers never delete a fresh lock', async () => {
    const file = storeFile()
    precreateLock(file, { pid: 999999, hostname: hostname(), createdAt: new Date().toISOString() })
    await Promise.all([1, 2, 3, 4, 5].map((i) => lockedAppendLine(file, JSON.stringify({ i }))))
    expect(lines(file)).toHaveLength(5)
    expect(lines(file).map((l) => (JSON.parse(l) as { i: number }).i).sort()).toEqual([1, 2, 3, 4, 5])
    expect(existsSync(`${file}.lock`)).toBe(false)
    expect(existsSync(`${file}.lock.reclaim`)).toBe(false)
  })

  it('orphaned .lock.reclaim older than 10 s removed', async () => {
    const file = storeFile()
    precreateLock(file, { pid: 999999, hostname: hostname(), createdAt: new Date().toISOString() })
    const reclaim = `${file}.lock.reclaim`
    mkdirSync(reclaim)
    const past = new Date(Date.now() - 20_000)
    utimesSync(reclaim, past, past)
    await lockedAppendLine(file, '{"a":1}')
    expect(lines(file)).toEqual(['{"a":1}'])
    expect(existsSync(reclaim)).toBe(false)
  })

  it('live holder times out', async () => {
    const file = storeFile()
    const lock = precreateLock(file, { pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() })
    const started = Date.now()
    const err = await lockedAppendLine(file, '{"a":1}', { timeoutMs: 200 }).then(() => null, (e: unknown) => e)
    expect(Date.now() - started).toBeLessThan(400)
    expect(err).toBeInstanceOf(LockTimeoutError)
    expect((err as Error).message).toContain(lock)
    expect((err as Error).message).toContain(`pid ${process.pid}`)
  })

  it('releases the lock when fn throws', async () => {
    const file = storeFile()
    await expect(withStoreLock(file, () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('lockedAppendIf null writes nothing', async () => {
    const file = storeFile()
    const res = await lockedAppendIf(file, () => null)
    expect(res).toEqual({ written: false })
    expect(existsSync(file)).toBe(false)
  })

  it('lockedAppendIf sees lines appended by an earlier holder', async () => {
    const file = storeFile()
    await lockedAppendLine(file, '{"first":1}')
    let seen = ''
    const res = await lockedAppendIf(file, (text) => { seen = text; return '{"second":2}' })
    expect(seen).toBe('{"first":1}\n')
    expect(res).toEqual({ written: true, line: '{"second":2}' })
    expect(lines(file)).toEqual(['{"first":1}', '{"second":2}'])
  })

  it('lockedAppendIf refuses to read a log over the size cap: decide never runs, nothing is written, the lock is released', async () => {
    const file = storeFile()
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `${'{"a":1}\n'.repeat(200)}`)
    let decided = false
    const err = await lockedAppendIf(file, () => { decided = true; return '{"b":2}' }, { maxReadBytes: 1000 }).then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(LogTooLargeError)
    expect((err as LogTooLargeError).sizeBytes).toBe(1600)
    expect((err as Error).message).toMatch(/too large/)
    expect(decided).toBe(false)
    expect(lines(file)).toHaveLength(200)
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('lockedAppendIf under the cap still works (default cap is 64 MiB)', async () => {
    const file = storeFile()
    await lockedAppendLine(file, '{"first":1}')
    expect(await lockedAppendIf(file, () => '{"second":2}')).toEqual({ written: true, line: '{"second":2}' })
    expect(MAX_RMW_BYTES).toBe(64 * 1024 * 1024)
  })

  it('marker format matches settings-writer', async () => {
    const file = storeFile()
    let marker: Record<string, unknown> = {}
    await withStoreLock(file, () => {
      marker = JSON.parse(readFileSync(join(`${file}.lock`, 'info.json'), 'utf8')) as Record<string, unknown>
    })
    expect(Object.keys(marker).sort()).toEqual(['createdAt', 'hostname', 'pid'])
    expect(marker['pid']).toBe(process.pid)
  })

  it('a lock whose live-pid marker is older than 60 s is stale and reclaimed (age beats liveness)', async () => {
    const file = storeFile()
    precreateLock(file, { pid: process.pid, hostname: hostname(), createdAt: new Date(Date.now() - 120_000).toISOString() })
    await lockedAppendLine(file, '{"a":1}', { timeoutMs: 500 })
    expect(lines(file)).toEqual(['{"a":1}'])
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  // A hostname mismatch is NOT proof of death (shared home dirs, containers, renamed hosts): another or empty host
  // is judged by marker age alone (> 60 s), never at once.
  it('a fresh marker from another host is NOT stale: the waiter times out instead of stealing the lock', async () => {
    const file = storeFile()
    const lock = precreateLock(file, { pid: process.pid, hostname: `${hostname()}-other`, createdAt: new Date().toISOString() })
    const err = await lockedAppendLine(file, '{"a":1}', { timeoutMs: 200 }).then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(LockTimeoutError)
    expect(existsSync(lock)).toBe(true)
  })

  it('a fresh marker with an empty hostname is NOT stale either', async () => {
    const file = storeFile()
    precreateLock(file, { pid: 999999, hostname: '', createdAt: new Date().toISOString() })
    const err = await lockedAppendLine(file, '{"a":1}', { timeoutMs: 200 }).then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(LockTimeoutError)
  })

  it('a marker from another host older than 60 s is stale and reclaimed', async () => {
    const file = storeFile()
    precreateLock(file, { pid: process.pid, hostname: `${hostname()}-other`, createdAt: new Date(Date.now() - 120_000).toISOString() })
    await lockedAppendLine(file, '{"a":1}', { timeoutMs: 500 })
    expect(lines(file)).toEqual(['{"a":1}'])
  })

  it('a stale lock whose reclaim mutex is held elsewhere times out naming the pid, not "no marker"', async () => {
    const file = storeFile()
    const lock = precreateLock(file, { pid: 999999, hostname: hostname(), createdAt: new Date().toISOString() })
    mkdirSync(`${lock}.reclaim`)
    const err = await lockedAppendLine(file, '{"a":1}', { timeoutMs: 150 }).then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(LockTimeoutError)
    expect((err as Error).message).toContain('pid 999999')
    expect((err as Error).message).not.toContain('no marker')
  })

  it('tryReclaim reports what it did: deleted, live (re-check found a live lock) or busy (mutex held)', async () => {
    const stale = storeFile()
    const staleLock = precreateLock(stale, { pid: 999999, hostname: hostname(), createdAt: new Date().toISOString() })
    expect(await tryReclaim(staleLock, 10_000)).toBe('deleted')
    expect(existsSync(staleLock)).toBe(false)

    const live = storeFile()
    const liveLock = precreateLock(live, { pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() })
    expect(await tryReclaim(liveLock, 10_000)).toBe('live')
    expect(existsSync(liveLock)).toBe(true)
    expect(existsSync(`${liveLock}.reclaim`)).toBe(false)

    const busy = storeFile()
    const busyLock = precreateLock(busy, { pid: 999999, hostname: hostname(), createdAt: new Date().toISOString() })
    mkdirSync(`${busyLock}.reclaim`)
    expect(await tryReclaim(busyLock, 10_000)).toBe('busy')
    expect(existsSync(busyLock)).toBe(true)
  })

  it('never modifies the mode of a pre-existing store dir (only new directories are 0700)', async () => {
    const file = storeFile()
    mkdirSync(join(file, '..'), { recursive: true })
    chmodSync(join(file, '..'), 0o755)
    const before = statSync(join(file, '..')).mode & 0o777
    await lockedAppendLine(file, '{"a":1}')
    expect(before).toBe(0o755)
    expect(statSync(join(file, '..')).mode & 0o777).toBe(0o755)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('creates a missing store dir 0700', async () => {
    const file = storeFile()
    await lockedAppendLine(file, '{"a":1}')
    expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700)
  })

  it('release leaves a lock alone when its marker names another holder', async () => {
    const file = storeFile()
    await withStoreLock(file, () => {
      writeFileSync(join(`${file}.lock`, 'info.json'), JSON.stringify({ pid: process.pid + 1, hostname: hostname(), createdAt: new Date().toISOString() }))
    })
    expect(existsSync(`${file}.lock`)).toBe(true)
  })

  it('a release that fails is warned about once per lock, and the call still returns its value', async () => {
    const file = storeFile()
    const warnings: string[] = []
    const run = () => withStoreLock(file, () => {
      const sub = join(`${file}.lock`, 'sub')
      mkdirSync(sub)
      writeFileSync(join(sub, 'x'), '')
      chmodSync(sub, 0o500)
      return 7
    }, { warn: (m) => warnings.push(m) })
    try {
      expect(await run()).toBe(7)
      chmodSync(join(`${file}.lock`, 'sub'), 0o700)
      rmSync(`${file}.lock`, { recursive: true, force: true })
      expect(await run()).toBe(7)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(/could not release/)
    } finally {
      try { chmodSync(join(`${file}.lock`, 'sub'), 0o700) } catch { /* already removed */ }
    }
  })
})
