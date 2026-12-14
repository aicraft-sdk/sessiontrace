import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// Injected fault: realpath of the temp dir fails (EACCES, ELOOP, ...). The exclusion check is only advisory for
// `tokentracker log`, so a write must never fail because of it (review round P4-remfix-2, L3).
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  const realpathSync = Object.assign(() => { throw Object.assign(new Error('loop'), { code: 'ELOOP' }) }, { native: real.realpathSync.native })
  return { ...real, default: { ...real, realpathSync }, realpathSync }
})

const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
const mkTmp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p))
  made.push(d)
  return d
}
let deps: typeof import('./deps.js')

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-dr-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-dr-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-dr-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-dr-claude-')
  isolateDataPathEnv(mkTmp)
  deps = await import('./deps.js')
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('default temp dirs when realpath fails', () => {
  it('defaultWorklogDeps and defaultExcludeContext do not throw and still list the plain temp dirs', () => {
    const d = deps.defaultWorklogDeps()
    expect(d.tmpDirs).toEqual(expect.arrayContaining(['/tmp', '/private/tmp', tmpdir()]))
    expect(() => deps.defaultExcludeContext()).not.toThrow()
  })
})
