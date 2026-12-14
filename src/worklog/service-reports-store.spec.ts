import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReportReader } from './service-reports.js'
import { MAX_READ_BYTES, logTooLargeReason } from './store.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// Readers must name the same refusal the writer does, for every odd store path: a symlink (dangling or not), a FIFO
// or a directory. None of them may read "no report log yet", hang or throw.
const made: string[] = []
afterEach(() => { for (const d of [...made.splice(0), ...fixtureTmpRoots.splice(0)]) rmSync(d, { recursive: true, force: true }) })
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tt-rep-store-'))
  made.push(d)
  return d
}
const DAY = { start: new Date(2026, 9, 1).getTime(), end: new Date(2026, 9, 2).getTime() }
const NOW = new Date(2026, 9, 1, 12).getTime()
const LINK = 'report log path is a symbolic link; refusing to follow'
const NOT_FILE = 'report log path is not a regular file'

async function promptly<T>(p: Promise<T>, ms = 3000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_r, rej) => { timer = setTimeout(() => rej(new Error(`hung for ${ms} ms`)), ms) })
  try {
    return await Promise.race([p, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function diagsOf(file: string): Promise<unknown[]> {
  const reader = createReportReader(fixtureDeps({ reportLogFile: file }))
  return [(await promptly(reader.status())).diag, (await promptly(reader.merge([], DAY, NOW))).diag]
}

describe('report reader with an odd store path', () => {
  it('a dangling symlinked store reports the symlink refusal, not "no report log yet"', async () => {
    const d = tmp()
    const store = join(d, 'dangling.jsonl')
    symlinkSync(join(d, 'nowhere.jsonl'), store)
    const want = { found: false, reason: LINK }
    expect(await diagsOf(store)).toEqual([want, want])
  })

  it('a symlink to a real file reports the same refusal', async () => {
    const d = tmp()
    writeFileSync(join(d, 'real.jsonl'), '')
    symlinkSync(join(d, 'real.jsonl'), join(d, 's.jsonl'))
    const want = { found: false, reason: LINK }
    expect(await diagsOf(join(d, 's.jsonl'))).toEqual([want, want])
  })

  it('a directory store reports "not a regular file"', async () => {
    const store = join(tmp(), 'dir.jsonl')
    mkdirSync(store)
    const want = { found: false, reason: NOT_FILE }
    expect(await diagsOf(store)).toEqual([want, want])
  })

  it('a FIFO store reports "not a regular file" without hanging', async () => {
    const store = join(tmp(), 'fifo.jsonl')
    try {
      execFileSync('mkfifo', [store], { stdio: 'ignore' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        console.warn('skipped: mkfifo is not available on this platform')
        return
      }
      throw err
    }
    const want = { found: false, reason: NOT_FILE }
    expect(await diagsOf(store)).toEqual([want, want])
  })

  it('a missing store is still "no report log yet"', async () => {
    const [status] = await diagsOf(join(tmp(), 'absent.jsonl'))
    expect(status).toMatchObject({ found: false, reason: expect.stringMatching(/^no report log yet/) })
  })
})

describe('the size diagnostic', () => {
  const MIB = 1024 * 1024
  it.each([
    [513 * MIB, 'report log is too large to read (513.0 MiB; limit 64 MiB)'],
    [Math.round(64.5 * MIB), 'report log is too large to read (64.5 MiB; limit 64 MiB)'],
    [MAX_READ_BYTES + 1, 'report log is too large to read (over the 64 MiB limit)'],
    [MAX_READ_BYTES + 100, 'report log is too large to read (over the 64 MiB limit)'],
    [undefined, 'report log is too large to read (limit 64 MiB)'],
  ])('%s bytes reads %j', (size, want) => {
    expect(logTooLargeReason(size)).toBe(want)
  })
})
