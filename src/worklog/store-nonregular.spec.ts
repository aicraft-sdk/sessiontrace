import { describe, it, expect, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendEvent, appendEventIf, readLog, type NewEvent } from './store.js'
import { lockedAppendIf, lockedAppendLine, StoreForeignOwnerError, StoreNotRegularError } from './store-protocol.js'

// A FIFO, device or directory as the store path must never hang a writer or a reader, and a store owned by another
// user is never written (fail closed). Real FIFOs where mkfifo exists; the uid check stubs process.getuid because a
// second uid is not available to a spec.
const made: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tt-nonreg-'))
  made.push(d)
  return d
}
const ev: NewEvent = { taskID: 't1', timestamp: '2026-10-01T09:00:00Z', kind: 'task.started', project: { name: 'a', path: '/fx/proj-a' }, taskTitle: 'x', source: { tool: 'claude' } }
const MSG = 'report log path is not a regular file'

function mkfifo(path: string): boolean {
  try {
    execFileSync('mkfifo', [path], { stdio: 'ignore' })
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false // no mkfifo on this platform
    throw err
  }
}

/** Races `p` against a timer: a hang becomes a failed assertion instead of a stuck worker. */
async function promptly<T>(p: Promise<T>, ms = 3000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_r, rej) => { timer = setTimeout(() => rej(new Error(`hung for ${ms} ms`)), ms) })
  try {
    return await Promise.race([p, timeout])
  } finally {
    clearTimeout(timer)
  }
}

describe('a non-regular store path', () => {
  it('a FIFO store: every writer and reader rejects promptly and no .lock is left', async () => {
    const d = tmp()
    const store = join(d, 'fifo.jsonl')
    if (!mkfifo(store)) {
      console.warn('skipped: mkfifo is not available on this platform')
      return
    }
    await expect(promptly(appendEvent(store, ev))).rejects.toThrow(StoreNotRegularError)
    await expect(promptly(appendEvent(store, ev))).rejects.toThrow(MSG)
    await expect(promptly(lockedAppendLine(store, '{"a":1}'))).rejects.toThrow(MSG)
    await expect(promptly(lockedAppendIf(store, () => '{"a":1}'))).rejects.toThrow(MSG)
    await expect(promptly(appendEventIf(store, ev, () => ({ ok: true })))).rejects.toThrow(MSG)
    await expect(promptly(readLog(store))).rejects.toThrow(StoreNotRegularError)
    expect(existsSync(`${store}.lock`)).toBe(false)
  })

  it('a directory store is refused the same way, without a .lock', async () => {
    const d = tmp()
    const store = join(d, 'dir.jsonl')
    mkdirSync(store)
    await expect(appendEvent(store, ev)).rejects.toThrow(MSG)
    await expect(readLog(store)).rejects.toThrow(MSG)
    expect(existsSync(`${store}.lock`)).toBe(false)
  })

  it('a regular store file still appends and reads', async () => {
    const store = join(tmp(), 'ok.jsonl')
    await appendEvent(store, ev)
    expect((await readLog(store)).events).toHaveLength(1)
  })
})

describe('a store owned by another user', () => {
  it('is never appended to: the file keeps its bytes and the error says why', async () => {
    const d = tmp()
    const store = join(d, 'theirs.jsonl')
    writeFileSync(store, '{"keep":1}\n', { mode: 0o666 })
    const uid = process.getuid?.()
    if (uid === undefined) return // no uids on this platform
    vi.spyOn(process as { getuid: () => number }, 'getuid').mockReturnValue(uid + 1)
    await expect(appendEvent(store, ev)).rejects.toThrow(StoreForeignOwnerError)
    await expect(appendEvent(store, ev)).rejects.toThrow('report log is owned by another user; refusing to write')
    await expect(lockedAppendIf(store, () => '{"a":1}')).rejects.toThrow(StoreForeignOwnerError)
    expect(readFileSync(store, 'utf8')).toBe('{"keep":1}\n')
    expect(existsSync(`${store}.lock`)).toBe(false)
  })

  it('a store owned by the current user is written', async () => {
    const store = join(tmp(), 'mine.jsonl')
    writeFileSync(store, '', { mode: 0o666 })
    await appendEvent(store, ev)
    expect((await readLog(store)).events).toHaveLength(1)
  })
})
