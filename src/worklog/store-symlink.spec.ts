import { describe, it, expect, afterAll } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReportReader } from './service-reports.js'
import { appendEvent, readLog, type NewEvent } from './store.js'
import { lockedAppendIf, lockedAppendLine, StoreSymlinkError } from './store-protocol.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// The report log path may be attacker- or typo-chosen (`--store`): a symlinked FILE is never followed (no append to,
// chmod of or creation of its target); symlinked directory components are allowed (a ~/.config dotfile setup).
const made: string[] = []
afterAll(() => { for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true }) })
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tt-symlink-'))
  made.push(d)
  return d
}
const ev: NewEvent = { taskID: 't1', timestamp: '2026-10-01T09:00:00Z', kind: 'task.started', project: { name: 'a', path: '/fx/proj-a' }, taskTitle: 'x', source: { tool: 'claude' } }
const MSG = 'report log path is a symbolic link; refusing to follow'

describe('store symlink refusal', () => {
  it('a symlinked store file is refused: the victim keeps its bytes and its mode', async () => {
    const d = tmp()
    const victim = join(d, 'bashrc')
    writeFileSync(victim, 'export A=1\n', { mode: 0o644 })
    chmodSync(victim, 0o644)
    const store = join(d, 'evil.jsonl')
    symlinkSync(victim, store)
    await expect(appendEvent(store, ev)).rejects.toThrow(StoreSymlinkError)
    await expect(appendEvent(store, ev)).rejects.toThrow(MSG)
    expect(readFileSync(victim, 'utf8')).toBe('export A=1\n')
    expect(statSync(victim).mode & 0o777).toBe(0o644)
    expect(existsSync(`${store}.lock`)).toBe(false)
  })

  it('a dangling symlink is refused and its target is not created', async () => {
    const d = tmp()
    const target = join(d, 'attacker-chosen.jsonl')
    const store = join(d, 'dangling.jsonl')
    symlinkSync(target, store)
    await expect(lockedAppendLine(store, '{"a":1}')).rejects.toThrow(StoreSymlinkError)
    await expect(lockedAppendIf(store, () => '{"a":1}')).rejects.toThrow(StoreSymlinkError)
    expect(existsSync(target)).toBe(false)
  })

  it('a symlinked file is refused by lockedAppendIf even when the target exists', async () => {
    const d = tmp()
    const victim = join(d, 'v')
    writeFileSync(victim, 'x\n')
    const store = join(d, 's.jsonl')
    symlinkSync(victim, store)
    await expect(lockedAppendIf(store, () => '{"a":1}')).rejects.toThrow(StoreSymlinkError)
    expect(readFileSync(victim, 'utf8')).toBe('x\n')
  })

  it('symlinked directory components are allowed', async () => {
    const d = tmp()
    const real = join(d, 'real')
    mkdirSync(real)
    symlinkSync(real, join(d, 'link'))
    await appendEvent(join(d, 'link', 'events.jsonl'), ev)
    expect(readFileSync(join(real, 'events.jsonl'), 'utf8')).toContain('"taskID":"t1"')
  })

  it('a regular store file written by us still tightens loose permissions to 0600', async () => {
    const d = tmp()
    const store = join(d, 'events.jsonl')
    writeFileSync(store, '', { mode: 0o666 })
    chmodSync(store, 0o666)
    await appendEvent(store, ev)
    expect(statSync(store).mode & 0o777).toBe(0o600)
  })

  it('readLog does not follow a symlinked store file', async () => {
    const d = tmp()
    const victim = join(d, 'v.jsonl')
    writeFileSync(victim, `${JSON.stringify({ ...ev, schemaVersion: 1, id: 'e1', timestamp: '2026-10-01T09:00:00.000Z' })}\n`)
    const store = join(d, 's.jsonl')
    symlinkSync(victim, store)
    await expect(readLog(store)).rejects.toMatchObject({ code: 'ERR_STORE_SYMLINK' })
  })

  it('the reader shows a diagnostic for a symlinked store file instead of throwing', async () => {
    const d = tmp()
    const victim = join(d, 'v.jsonl')
    writeFileSync(victim, '{"x":1}\n')
    const store = join(d, 's.jsonl')
    symlinkSync(victim, store)
    const reader = createReportReader(fixtureDeps({ reportLogFile: store }))
    expect((await reader.status()).diag).toEqual({ found: false, reason: MSG })
  })
})
