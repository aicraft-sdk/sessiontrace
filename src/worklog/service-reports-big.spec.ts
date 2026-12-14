import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReportReader } from './service-reports.js'
import { readLog } from './store.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'
import { makeSparseFile, SPARSE_SKIP_MESSAGE } from '../__fixtures__/worklog/sparse.js'

// A report log of hundreds of MiB must be a diagnostic, never a 500: Node 22 throws a code-less
// RangeError ('Invalid string length') for utf8 reads of roughly 512 MiB to 2 GiB.
const DAY = { start: new Date(2026, 9, 1).getTime(), end: new Date(2026, 9, 2).getTime() }
const NOW = new Date(2026, 9, 1, 12).getTime()
const MIB = 1024 * 1024
const made: string[] = []
// Cleaned after every test, so a failing test never leaves a sparse 513 MiB file behind.
afterEach(() => { for (const d of [...made.splice(0), ...fixtureTmpRoots.splice(0)]) rmSync(d, { recursive: true, force: true }) })

function sparseLog(bytes: number): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'tt-rep-big-'))
  made.push(dir)
  const file = join(dir, 'events.jsonl')
  if (!makeSparseFile(file, bytes)) {
    console.warn(SPARSE_SKIP_MESSAGE)
    return null
  }
  return file
}

const REASON = 'report log is too large to read (513.0 MiB; limit 64 MiB)'

describe('report reader with a giant log', () => {
  it('status() and merge() give the size diagnostic for a real 513 MiB sparse file', async () => {
    const file = sparseLog(513 * MIB)
    if (!file) return
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }))
    expect((await reader.status()).diag).toEqual({ found: false, reason: REASON })
    const merged = await reader.merge([], DAY, NOW)
    expect(merged.diag).toEqual({ found: false, reason: REASON })
    expect(merged.tasks).toEqual([])
  })

  it('readLog itself refuses an oversized file with a typed error', async () => {
    const file = sparseLog(513 * MIB)
    if (!file) return
    await expect(readLog(file)).rejects.toMatchObject({ code: 'ERR_LOG_TOO_LARGE' })
  })

  it('a code-less RangeError from the read maps to the same diagnostic, logged once per minute', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-rep-big-'))
    made.push(dir)
    const file = join(dir, 'events.jsonl')
    writeFileSync(file, '{"x":1}\n')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reader = createReportReader(fixtureDeps({ reportLogFile: file }), { read: () => { throw new RangeError('Invalid string length') } })
    const a = await reader.merge([], DAY, NOW)
    await reader.status()
    expect(a.diag.found).toBe(false)
    expect(a.diag.reason).toMatch(/^report log is too large to read/)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
