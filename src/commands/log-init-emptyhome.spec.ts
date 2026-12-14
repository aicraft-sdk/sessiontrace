import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// `log init` must never resolve an empty HOME or an empty --claude-md / --rules-dir to the working directory.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let init: typeof import('./log-init.js')

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-ie-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-ie-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-ie-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-ie-claude-')
  isolateDataPathEnv(mkTmp)
  init = await import('./log-init.js')
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function run(opts: Parameters<typeof import('./log-init.js').runLogInit>[0], env: Record<string, string | undefined> = {}): { code: number; out: string; err: string } {
  const before: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) {
    before[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  let out = ''
  let err = ''
  try {
    const code = init.runLogInit(opts, { stdout: (s) => { out += s }, stderr: (s) => { err += s } })
    return { code, out, err }
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const EMPTY_HOME = { HOME: '', CLAUDE_CONFIG_DIR: undefined }
const cwdListing = (): string[] => readdirSync(process.cwd()).sort()

describe('log init with an empty HOME', () => {
  for (const [label, opts] of [
    ['install-claude', { installClaude: true }],
    ['install-cursor', { installCursor: true }],
    ['uninstall', { uninstall: true }],
  ] as const) {
    it(`${label} with no explicit path exits 1 with a clear message and writes nothing`, () => {
      const before = cwdListing()
      const r = run(opts, EMPTY_HOME)
      expect(r.code).toBe(1)
      expect(r.err).toMatch(/home directory is empty/)
      expect(cwdListing()).toEqual(before)
    })
  }

  it('install-claude works with an empty HOME when CLAUDE_CONFIG_DIR names the directory', () => {
    const dir = mkTmp('tt-ie-cfg-')
    const r = run({ installClaude: true }, { HOME: '', CLAUDE_CONFIG_DIR: dir })
    expect(r.code, r.err).toBe(0)
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true)
  })

  it('explicit paths work with an empty HOME', () => {
    const dir = mkTmp('tt-ie-explicit-')
    const r = run({ installClaude: true, installCursor: true, claudeMd: join(dir, 'CLAUDE.md'), rulesDir: join(dir, 'rules') }, EMPTY_HOME)
    expect(r.code, r.err).toBe(0)
  })
})

describe('log init rejects empty path flags', () => {
  for (const [label, opts] of [
    ['--claude-md with install', { installClaude: true, claudeMd: '' }],
    ['--rules-dir with install', { installCursor: true, rulesDir: '' }],
    ['--claude-md with uninstall', { uninstall: true, claudeMd: '' }],
    ['--rules-dir with uninstall', { uninstall: true, rulesDir: '' }],
    ['a blank --claude-md', { installClaude: true, claudeMd: '   ' }],
  ] as const) {
    it(`${label} '' exits 2 and never resolves to the working directory`, () => {
      const before = cwdListing()
      const r = run(opts)
      expect(r.code).toBe(2)
      expect(r.err).toMatch(/must not be empty/)
      expect(cwdListing()).toEqual(before)
    })
  }
})
