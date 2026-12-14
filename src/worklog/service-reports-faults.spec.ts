import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Faults that real files cannot produce: a log too large for a string, EIO on read. The report log is
// optional, so each one must become a diagnostic (never a throw into /api/day), logged once per code per minute.
const faults = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    // The log is read through an opened handle (size check and no-follow open), so the fault is injected on handle.readFile.
    open: (async (p: never, ...rest: never[]) => {
      const fh = await (actual.open as (...a: unknown[]) => Promise<import('node:fs/promises').FileHandle>)(p, ...rest)
      const code = faults.get(String(p))
      if (!code) return fh
      fh.readFile = (() => { throw Object.assign(new Error(`${code}: injected`), { code }) }) as typeof fh.readFile
      return fh
    }) as typeof actual.open,
  }
})

import { createReportReader } from './service-reports.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

const DAY = { start: new Date(2026, 9, 1).getTime(), end: new Date(2026, 9, 2).getTime() }
const NOW = new Date(2026, 9, 1, 12).getTime()
const made: string[] = []
afterAll(() => { for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true }) })
beforeEach(() => { faults.clear(); vi.restoreAllMocks() })

function logFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-rep-faults-'))
  made.push(dir)
  const file = join(dir, 'events.jsonl')
  writeFileSync(file, '{"x":1}\n')
  return file
}

describe('report reader fs faults', () => {
  it.each(['ERR_STRING_TOO_LONG', 'ERR_FS_FILE_TOO_LARGE', 'ERR_BUFFER_TOO_LARGE', 'EIO', 'EMFILE'])('%s is a diagnostic, not a throw', async (code) => {
    const file = logFile()
    faults.set(file, code)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }))
    const merged = await reader.merge([], DAY, NOW)
    expect(merged.diag).toEqual({ found: false, reason: `report log could not be read (${code})` })
    expect(merged.tasks).toEqual([])
    expect((await reader.status()).diag).toEqual({ found: false, reason: `report log could not be read (${code})` })
  })

  it('a genuine bug (a non-filesystem error) still propagates', async () => {
    const file = logFile()
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }), { read: () => { throw new TypeError('bug') } })
    await expect(reader.merge([], DAY, NOW)).rejects.toThrow('bug')
  })

  it('logs once per code per 60 s however often it is polled', async () => {
    const file = logFile()
    faults.set(file, 'ERR_STRING_TOO_LONG')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let now = NOW
    const reader = createReportReader(fixtureDeps({ reportLogFile: file, now: () => now }))
    for (let i = 0; i < 6; i++) { await reader.merge([], DAY, now); await reader.status() }
    expect(spy).toHaveBeenCalledTimes(1)
    expect(String(spy.mock.calls[0]![0])).toContain('ERR_STRING_TOO_LONG')
    faults.set(file, 'EIO')
    await reader.merge([], DAY, now)
    expect(spy).toHaveBeenCalledTimes(2)
    now += 61_000
    await reader.merge([], DAY, now)
    await reader.merge([], DAY, now)
    expect(spy).toHaveBeenCalledTimes(3)
    expect(String(spy.mock.calls[2]![0])).toContain('EIO')
  })
})

describe('read-failure throttle and the clock (L7)', () => {
  it('a backward clock step does not keep a read failure silent', async () => {
    const file = logFile()
    faults.set(file, 'EIO')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let now = NOW
    const reader = createReportReader(fixtureDeps({ reportLogFile: file, now: () => now }))
    await reader.merge([], DAY, now)
    now -= 3_600_000
    await reader.merge([], DAY, now)
    expect(spy).toHaveBeenCalledTimes(2)
  })
})

describe('reported project root resolution faults (L7)', () => {
  const failingProbe = { stat: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }, readFile: () => null }
  const startLine = (taskID: string, path: string): string => JSON.stringify({
    schemaVersion: 1, id: `id-${taskID}`, taskID, timestamp: new Date(2026, 9, 1, 9).toISOString(), kind: 'task.started',
    project: { name: 'p', path }, source: { tool: 'claude' },
  })
  function logWith(paths: string[]): string {
    const file = logFile()
    writeFileSync(file, `${paths.map((p, i) => startLine(`t${i}`, p)).join('\n')}\n`)
    return file
  }
  const resolveLogs = (spy: ReturnType<typeof vi.spyOn>): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('could not resolve a reported project root'))

  it('logs once per path per 60 s: repeated polls are silent, another path logs, the window reopens', async () => {
    const file = logWith(['/fx/proj-a', '/fx/proj-b'])
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let now = NOW
    const reader = createReportReader(fixtureDeps({ reportLogFile: file, now: () => now, probe: failingProbe }))
    for (let i = 0; i < 5; i++) await reader.merge([], DAY, now)
    expect(resolveLogs(spy)).toHaveLength(2)
    now += 61_000
    await reader.merge([], DAY, now)
    expect(resolveLogs(spy)).toHaveLength(4)
  })

  it('a backward clock step does not suppress the log', async () => {
    const file = logWith(['/fx/proj-a'])
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let now = NOW
    const reader = createReportReader(fixtureDeps({ reportLogFile: file, now: () => now, probe: failingProbe }))
    await reader.merge([], DAY, now)
    now -= 3_600_000
    await reader.merge([], DAY, now)
    expect(resolveLogs(spy)).toHaveLength(2)
  })

  it('the throttle map is bounded: after far more distinct paths than it keeps, the oldest path logs again', async () => {
    const paths = Array.from({ length: 600 }, (_, i) => `/fx/many/p${i}`)
    const file = logWith(paths)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reader = createReportReader(fixtureDeps({ reportLogFile: file, probe: failingProbe }))
    await reader.merge([], DAY, NOW)
    expect(resolveLogs(spy)).toHaveLength(600)
    await reader.merge([], DAY, NOW)
    // Only the newest 256 paths are remembered, so the first path (long evicted) logs again: the map did not grow to 600.
    expect(resolveLogs(spy).length).toBeGreaterThan(600)
  })
})

