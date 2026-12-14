import { describe, it, expect, afterAll } from 'vitest'
import { constants, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeFailures, READ_FLAGS, readRegularFile, type FileHandleLike, type ReadFs } from './read-file.js'

interface Trace { flags: number[]; reads: number; closed: number }

function fakeFs(opts: { isFile?: boolean; size?: number; openError?: unknown; readError?: unknown; closeError?: unknown; content?: string }, trace: Trace): ReadFs {
  return {
    open: async (_path, flags) => {
      trace.flags.push(flags)
      if (opts.openError) throw opts.openError
      const content = Buffer.from(opts.content ?? '')
      const handle: FileHandleLike = {
        stat: async () => ({ isFile: () => opts.isFile ?? true, size: opts.size ?? content.length }),
        read: async (buf) => {
          trace.reads += 1
          if (opts.readError) throw opts.readError
          buf.set(content.subarray(0, buf.length))
          return { bytesRead: Math.min(buf.length, content.length) }
        },
        close: async () => { trace.closed += 1; if (opts.closeError) throw opts.closeError },
      }
      return handle
    },
  }
}

const trace = (): Trace => ({ flags: [], reads: 0, closed: 0 })
const code = (c: string): Error => Object.assign(new Error(c), { code: c })

describe('readRegularFile opens without following links or blocking', () => {
  it('passes O_NONBLOCK and O_NOFOLLOW to open', async () => {
    const t = trace()
    await readRegularFile('/x', 100, 1000, fakeFs({ content: 'hi' }, t))
    expect(t.flags).toHaveLength(1)
    expect(t.flags[0]! & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK)
    expect(t.flags[0]! & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW)
    expect(t.flags[0]).toBe(READ_FLAGS)
  })

  it('a handle that is not a regular file (FIFO swapped in after listing) is closed and never read', async () => {
    const t = trace()
    expect(await readRegularFile('/x', 100, 1000, fakeFs({ isFile: false, size: 0 }, t))).toEqual({ kind: 'not-regular' })
    expect(t.reads).toBe(0)
    expect(t.closed).toBe(1)
  })

  it('reads exactly the size reported by fstat, and keeps a BOM like readFileSync', async () => {
    const t = trace()
    const r = await readRegularFile('/x', 100, 1000, fakeFs({ content: '\uFEFFabc' }, t))
    expect(r).toEqual({ kind: 'ok', text: '\uFEFFabc', bytes: 6 })
    expect(t.closed).toBe(1)
  })

  it('over the per-file cap is too-large and over the remaining budget is over-budget; neither reads', async () => {
    const t = trace()
    expect(await readRegularFile('/x', 10, 1000, fakeFs({ size: 11 }, t))).toEqual({ kind: 'too-large' })
    expect(await readRegularFile('/x', 100, 5, fakeFs({ size: 6 }, t))).toEqual({ kind: 'over-budget' })
    expect(t.reads).toBe(0)
    expect(t.closed).toBe(2)
  })

  it('ELOOP (a link under O_NOFOLLOW) is not-regular; EACCES and ENOENT are unreadable; others are bugs and propagate', async () => {
    expect(await readRegularFile('/x', 1, 1, fakeFs({ openError: code('ELOOP') }, trace()))).toEqual({ kind: 'not-regular' })
    expect(await readRegularFile('/x', 1, 1, fakeFs({ openError: code('EACCES') }, trace()))).toEqual({ kind: 'unreadable' })
    expect(await readRegularFile('/x', 1, 1, fakeFs({ openError: code('ENOENT') }, trace()))).toEqual({ kind: 'unreadable' })
    await expect(readRegularFile('/x', 1, 1, fakeFs({ openError: new TypeError('bug') }, trace()))).rejects.toThrow('bug')
  })

  it('a failing read still closes the handle', async () => {
    const t = trace()
    expect(await readRegularFile('/x', 100, 100, fakeFs({ content: 'abc', readError: code('EIO') }, t))).toEqual({ kind: 'unreadable' })
    expect(t.closed).toBe(1)
  })
})

describe('a failing close never fails the collection', () => {
  it('a close error after a successful read keeps the text and is only counted', async () => {
    const before = closeFailures()
    const t = trace()
    expect(await readRegularFile('/x', 100, 100, fakeFs({ content: 'abc', closeError: code('EIO') }, t))).toEqual({ kind: 'ok', text: 'abc', bytes: 3 })
    expect(closeFailures()).toBe(before + 1)
  })

  it('a close error on top of a read error still gives the read error result, and an error without a code is swallowed too', async () => {
    const before = closeFailures()
    expect(await readRegularFile('/x', 100, 100, fakeFs({ content: 'abc', readError: code('EIO'), closeError: code('EIO') }, trace()))).toEqual({ kind: 'unreadable' })
    expect(await readRegularFile('/x', 100, 100, fakeFs({ content: 'abc', closeError: new TypeError('odd') }, trace()))).toEqual({ kind: 'ok', text: 'abc', bytes: 3 })
    expect(closeFailures()).toBe(before + 2)
  })

  it('a not-regular result is not turned into an error by a failing close', async () => {
    expect(await readRegularFile('/x', 100, 100, fakeFs({ isFile: false, closeError: code('EIO') }, trace()))).toEqual({ kind: 'not-regular' })
  })
})

describe('readRegularFile on the real file system', () => {
  const dirs: string[] = []
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
  const dir = (): string => { const d = mkdtempSync(join(tmpdir(), 'tt-cfm-rf-')); dirs.push(d); return d }

  it('reads a regular file and refuses a symlink to one', async () => {
    const d = dir()
    writeFileSync(join(d, 'a.jsonl'), 'line\n')
    symlinkSync(join(d, 'a.jsonl'), join(d, 'link.jsonl'))
    expect(await readRegularFile(join(d, 'a.jsonl'), 100, 100)).toEqual({ kind: 'ok', text: 'line\n', bytes: 5 })
    expect(await readRegularFile(join(d, 'link.jsonl'), 100, 100)).toEqual({ kind: 'not-regular' })
  })

  it('returns at once for a FIFO instead of blocking on it', async () => {
    const d = dir()
    const made = spawnSync('mkfifo', [join(d, 'pipe.jsonl')])
    if (made.status !== 0) return
    expect(await readRegularFile(join(d, 'pipe.jsonl'), 100, 100)).toEqual({ kind: 'not-regular' })
  })
})
