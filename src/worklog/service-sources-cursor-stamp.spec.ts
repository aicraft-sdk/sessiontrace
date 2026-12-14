import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureDeps } from '../__fixtures__/worklog/fixture-deps.js'
import { createSourceCollector, type SourceCollector } from './service-sources.js'
import type { WorklogDeps } from './deps.js'

// The status stamp must follow `<cursorBaseDir>/projects/*/agent-transcripts`, which collect()
// reads on every day() (these agent chats have no state.vscdb header). Needs no SQLite: the
// Cursor DB paths stay absent.
const statCount = vi.hoisted(() => ({ n: 0 }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: ((...a: Parameters<typeof actual.lstat>) => { statCount.n++; return actual.lstat(...a) }) as typeof actual.lstat,
    stat: ((...a: Parameters<typeof actual.stat>) => { statCount.n++; return actual.stat(...a) }) as typeof actual.stat,
  }
})

const made: string[] = []
const collectors: SourceCollector[] = []
let prevTz: string | undefined
let clock = new Date(2026, 9, 1, 10, 0).getTime()
const NOON = new Date(2026, 9, 1, 12, 0)
const later = (s: number) => new Date(NOON.getTime() + s * 1000)

function setup(extraOld = 0) {
  const base = mkdtempSync(join(tmpdir(), 'tt-stamp-'))
  made.push(base)
  const dir = join(base, 'projects', '-fx-proj-a', 'agent-transcripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'old1.jsonl'), '{}\n')
  utimesSync(join(dir, 'old1.jsonl'), NOON, NOON)
  const ancient = new Date(2026, 0, 2)
  for (let i = 0; i < extraOld; i++) {
    writeFileSync(join(dir, `bulk-${i}.jsonl`), '{}\n')
    utimesSync(join(dir, `bulk-${i}.jsonl`), ancient, ancient)
  }
  for (const d of [dir, join(base, 'projects', '-fx-proj-a'), join(base, 'projects')]) utimesSync(d, NOON, NOON)
  return { base, dir, deps: fixtureDeps({ cursorBaseDir: base, now: () => clock }) }
}
function make(deps: WorklogDeps): SourceCollector {
  const c = createSourceCollector(deps, { background: false })
  collectors.push(c)
  return c
}

beforeAll(() => { prevTz = process.env['TZ']; process.env['TZ'] = 'Europe/Madrid' })
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of made) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => { clock = new Date(2026, 9, 1, 10, 0).getTime() })
afterEach(() => { for (const c of collectors.splice(0)) c.close() })

describe('status stamp follows Cursor agent transcripts', () => {
  it('stamp changes when a Cursor agent transcript is added', async () => {
    const { dir, deps } = setup()
    const c = make(deps)
    const before = (await c.status()).stamp
    clock += 10_000
    writeFileSync(join(dir, 'new2.jsonl'), '{}\n')
    utimesSync(dir, later(20), later(20)) // a new file bumps its directory's mtime
    expect((await c.status()).stamp).not.toBe(before)
  })

  it('stamp changes when a Cursor agent transcript is appended to', async () => {
    const { dir, deps } = setup()
    const c = make(deps)
    const before = (await c.status()).stamp
    clock += 10_000 // inside the listing TTL: the recent set is re-statted, not re-listed
    appendFileSync(join(dir, 'old1.jsonl'), '{"role":"user"}\n')
    utimesSync(join(dir, 'old1.jsonl'), later(20), later(20)) // an append bumps only the file's own mtime
    expect((await c.status()).stamp).not.toBe(before)
  })

  it('stamp stays stable across polls when nothing changes', async () => {
    const { deps } = setup()
    const c = make(deps)
    const a = (await c.status()).stamp
    clock += 10_000
    expect((await c.status()).stamp).toBe(a)
    clock += 120_000 // past the listing TTL: a re-list of unchanged files changes nothing
    expect((await c.status()).stamp).toBe(a)
  })

  it('does not stat the whole history per status call', async () => {
    const { deps } = setup(150)
    const c = make(deps)
    await c.status()
    statCount.n = 0
    clock += 10_000
    await c.status()
    expect(statCount.n).toBeGreaterThan(0)
    expect(statCount.n).toBeLessThan(25)
  })

  it('tolerates a missing projects directory', async () => {
    const deps = fixtureDeps({ now: () => clock })
    const st = await make(deps).status()
    expect(st.stamp.split(':').at(-1)).toBe('0') // no transcript tree: contributes 0, no throw
  })
})
