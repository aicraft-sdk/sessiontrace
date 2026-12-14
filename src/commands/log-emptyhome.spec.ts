import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// An empty HOME makes os.homedir() return '' and the default report log path ".config/tokentracker/worklog/events.jsonl",
// relative to whatever directory the command runs in. The default store path must never be relative.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_CACHE_DIR', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let deps: typeof import('../worklog/deps.js')
let log: typeof import('./log.js')

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-eh-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-eh-cache-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-eh-claude-')
  delete process.env['TOKENTRACKER_CONFIG_DIR']
  delete process.env['TOKENTRACKER_WORKLOG_FILE']
  isolateDataPathEnv(mkTmp)
  deps = await import('../worklog/deps.js')
  log = await import('./log.js')
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('the default report log path with an unusable home', () => {
  it('is absolute with a normal HOME', () => {
    expect(isAbsolute(deps.defaultStorePath())).toBe(true)
  })

  it('throws instead of returning a path relative to the working directory when HOME is empty', () => {
    const home = process.env['HOME']
    process.env['HOME'] = ''
    try {
      expect(() => deps.defaultStorePath()).toThrow(/home directory/)
    } finally {
      process.env['HOME'] = home
    }
  })

  it('an explicit TOKENTRACKER_WORKLOG_FILE still works with an empty HOME', () => {
    const home = process.env['HOME']
    const file = join(mkTmp('tt-eh-file-'), 'e.jsonl')
    process.env['HOME'] = ''
    process.env['TOKENTRACKER_WORKLOG_FILE'] = file
    try {
      expect(deps.defaultStorePath()).toBe(file)
    } finally {
      process.env['HOME'] = home
      delete process.env['TOKENTRACKER_WORKLOG_FILE']
    }
  })
})

describe('log start with an empty HOME', () => {
  it('exits 1 with one stderr line and writes nothing relative to the working directory', async () => {
    const home = process.env['HOME']
    const before = existsSync(join(process.cwd(), '.config'))
    let err = ''
    process.env['HOME'] = ''
    let code: number
    try {
      code = await log.runLogStart({ title: 'x' }, {
        stdout: () => undefined, stderr: (s) => { err += s }, env: {}, cwd: () => mkTmp('tt-eh-cwd-'), now: () => new Date(), pathExists: () => true, exclude: () => ({ home: '/fx-home', tmpDirs: ['/fx-tmp'], recapCwd: '/fx-cache/worklog-recap-cwd', extra: [] }),
      })
    } finally {
      process.env['HOME'] = home
    }
    expect(code).toBe(1)
    expect(err).toMatch(/home directory/)
    expect(existsSync(join(process.cwd(), '.config'))).toBe(before)
  })
})

describe('log fails fast, and says so plainly, when the report log path cannot be resolved', () => {
  async function runStart(env: Record<string, string | undefined>): Promise<{ code: number; err: string }> {
    const before: Record<string, string | undefined> = {}
    for (const k of Object.keys(env)) before[k] = process.env[k]
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    let err = ''
    try {
      const code = await log.runLogStart({ title: 'x' }, {
        stdout: () => undefined, stderr: (s) => { err += s }, env: {}, cwd: () => mkTmp('tt-eh-cwd-'), now: () => new Date(), pathExists: () => true, exclude: () => ({ home: '/fx-home', tmpDirs: ['/fx-tmp'], recapCwd: '/fx-cache/worklog-recap-cwd', extra: [] }),
      })
      return { code, err }
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  it('a relative TOKENTRACKER_CONFIG_DIR exits 1 naming the variable, not "unexpected error"', async () => {
    const r = await runStart({ TOKENTRACKER_CONFIG_DIR: 'relative/config', TOKENTRACKER_WORKLOG_FILE: undefined })
    expect(r.code).toBe(1)
    expect(r.err).toBe('tokentracker log: TOKENTRACKER_CONFIG_DIR must be an absolute path or start with ~/ (got "relative/config")\n')
  })

  it('an empty HOME exits 1 with the plain message, not "unexpected error"', async () => {
    const r = await runStart({ HOME: '', TOKENTRACKER_CONFIG_DIR: undefined, TOKENTRACKER_WORKLOG_FILE: undefined })
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/^tokentracker log: cannot locate the report log: the home directory is empty or not an absolute path/)
    expect(r.err).not.toMatch(/unexpected error/)
  })

  it('a real unexpected error keeps the "unexpected error" label', () => {
    let err = ''
    expect(log.reportFailure(new TypeError('boom'), { stdout: () => undefined, stderr: (s) => { err += s }, env: {}, cwd: () => '/', now: () => new Date(), pathExists: () => true, exclude: () => ({ home: '/', tmpDirs: [], recapCwd: '/', extra: [] }) }, undefined)).toBe(1)
    expect(err).toBe('tokentracker log: unexpected error: boom\n')
  })
})
