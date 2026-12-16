// The move from the tokentracker name: SESSIONTRACE_* env vars with TOKENTRACKER_* still read, data folders moved once
// from ~/.cache|.config/tokentracker with a link left behind, the old folder used until then, and doctor's report.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEnv, envValue } from './env-names.js'
import { cacheDir, configDir, homeConfigDir, migrateLegacyDirs } from './paths.js'
import { checkDataFolders } from './commands/doctor.js'
import { noteLegacyMoves } from './cli-gate.js'
import { isOwnHookCommand } from './commands/hook-ownership.js'

describe('env names', () => {
  it('reads SESSIONTRACE_ first, then the old TOKENTRACKER_ name', () => {
    expect(readEnv('CACHE_DIR', { TOKENTRACKER_CACHE_DIR: '/old' })).toBe('/old')
    expect(readEnv('CACHE_DIR', { SESSIONTRACE_CACHE_DIR: '/new', TOKENTRACKER_CACHE_DIR: '/old' })).toBe('/new')
    expect(readEnv('CACHE_DIR', {})).toBeUndefined()
    expect(envValue('INDEX_DB', { SESSIONTRACE_INDEX_DB: '' })).toEqual({ name: 'SESSIONTRACE_INDEX_DB', value: '' })
    // A blank new name never hides a real old one.
    expect(readEnv('CACHE_DIR', { SESSIONTRACE_CACHE_DIR: ' ', TOKENTRACKER_CACHE_DIR: '/old' })).toBe('/old')
  })
})

describe('data folders', () => {
  let home: string
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'st-rename-home-')))
    vi.stubEnv('HOME', home)
    vi.stubEnv('TOKENTRACKER_CACHE_DIR', '')
    vi.stubEnv('TOKENTRACKER_CONFIG_DIR', '')
    vi.stubEnv('SESSIONTRACE_CACHE_DIR', '')
    vi.stubEnv('SESSIONTRACE_CONFIG_DIR', '')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })
  const legacy = (kind: string): string => join(home, kind, 'tokentracker')
  const current = (kind: string): string => join(home, kind, 'sessiontrace')

  it('a fresh install uses the sessiontrace folders and moves nothing', () => {
    expect(cacheDir()).toBe(current('.cache'))
    expect(configDir()).toBe(current('.config'))
    expect(migrateLegacyDirs()).toEqual([])
    expect(existsSync(legacy('.cache'))).toBe(false)
  })

  it('uses the old folder until it has moved, then moves it and leaves a link', async () => {
    mkdirSync(legacy('.cache'), { recursive: true })
    mkdirSync(legacy('.config'), { recursive: true })
    writeFileSync(join(legacy('.config'), 'config.json'), '{"currency":"EUR"}')
    expect(cacheDir()).toBe(legacy('.cache'))
    expect(homeConfigDir()).toBe(legacy('.config'))

    const moves = migrateLegacyDirs()
    expect(moves.map((m) => m.result)).toEqual(['moved', 'moved'])
    expect(cacheDir()).toBe(current('.cache'))
    expect(readFileSync(join(configDir(), 'config.json'), 'utf8')).toContain('EUR')
    // The old path is a link to the new folder, so an older engine still finds its data.
    expect(lstatSync(legacy('.config')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(legacy('.config'), 'config.json'), 'utf8')).toContain('EUR')

    // Once moved, nothing happens again.
    expect(migrateLegacyDirs()).toEqual([])
    expect((await checkDataFolders()).status).toBe('PASS')
  })

  it('leaves both folders when both exist, and the new one wins', async () => {
    mkdirSync(legacy('.cache'), { recursive: true })
    mkdirSync(current('.cache'), { recursive: true })
    expect(migrateLegacyDirs().map((m) => m.result)).toEqual(['both-exist'])
    expect(cacheDir()).toBe(current('.cache'))
    const check = await checkDataFolders()
    expect(check.status).toBe('WARN')
    expect(check.hint).toContain('left over')
  })

  it('doctor reports an old folder that has not moved yet', async () => {
    mkdirSync(legacy('.config'), { recursive: true })
    const check = await checkDataFolders()
    expect(check.status).toBe('WARN')
    expect(check.hint).toContain('has not moved')
  })

  it('an override is used as is and never moved', () => {
    const dir = join(home, 'elsewhere')
    vi.stubEnv('TOKENTRACKER_CACHE_DIR', dir)
    expect(cacheDir()).toBe(dir)
    vi.stubEnv('SESSIONTRACE_CACHE_DIR', join(home, 'newer'))
    expect(cacheDir()).toBe(join(home, 'newer'))
  })

  it('says on stderr what moved, or why it stayed', () => {
    const lines: string[] = []
    noteLegacyMoves([
      { from: '/h/.cache/tokentracker', to: '/h/.cache/sessiontrace', result: 'moved' },
      { from: '/h/.config/tokentracker', to: '/h/.config/sessiontrace', result: 'failed', error: 'EBUSY' },
      { from: '/x', to: '/y', result: 'both-exist' },
    ], { write: (t) => lines.push(t) })
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('moved /h/.cache/tokentracker to /h/.cache/sessiontrace')
    expect(lines[1]).toContain('still using /h/.config/tokentracker')
  })
})

describe('hooks under either name', () => {
  it('recognises hooks written as tokentracker and as sessiontrace', () => {
    expect(isOwnHookCommand('tokentracker hook-handler --event Stop')).toBe(true)
    expect(isOwnHookCommand('sessiontrace hook-handler --event Stop')).toBe(true)
  })
})
