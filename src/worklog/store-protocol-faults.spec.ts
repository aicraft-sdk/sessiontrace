import { describe, it, expect, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Injected fault: the lock marker cannot be written. Acquiring a lock without a marker would leave other
// processes unable to tell a live holder from a crashed one, so the acquisition must fail instead.

let failMarker = false
let foreignMarker = false
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>()
  return {
    ...real,
    writeFile: (async (...args: Parameters<typeof real.writeFile>) => {
      if (failMarker && String(args[0]).endsWith('info.json')) {
        // Simulates a reclaimer deleting our lock and another process re-taking it before our write error surfaces.
        if (foreignMarker) await real.writeFile(args[0], JSON.stringify({ pid: process.pid + 1, hostname: 'elsewhere', createdAt: new Date().toISOString() }))
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      }
      return real.writeFile(...args)
    }) as typeof real.writeFile,
  }
})

const made: string[] = []
afterEach(() => {
  failMarker = false
  foreignMarker = false
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('store-protocol marker faults', () => {
  it('a marker that cannot be written aborts the acquisition: fn never runs and no lock is left behind', async () => {
    const { withStoreLock } = await import('./store-protocol.js')
    const dir = mkdtempSync(join(tmpdir(), 'tt-store-fault-'))
    made.push(dir)
    const file = join(dir, 'events.jsonl')
    let ran = false
    failMarker = true
    await expect(withStoreLock(file, () => { ran = true })).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(ran).toBe(false)
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('a marker-write abort leaves a lock that now carries someone else\'s marker alone', async () => {
    const { withStoreLock } = await import('./store-protocol.js')
    const dir = mkdtempSync(join(tmpdir(), 'tt-store-fault-'))
    made.push(dir)
    const file = join(dir, 'events.jsonl')
    failMarker = true
    foreignMarker = true
    await expect(withStoreLock(file, () => undefined)).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(existsSync(`${file}.lock`)).toBe(true)
  })
})
