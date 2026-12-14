import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  HomeUnavailableError,
  PathEnvError,
  cacheDir,
  cacheDirOrNull,
  configDir,
  configDirOrNull,
  homeConfigDir,
  homeDir,
  homeProblem,
  pathProblem,
  resolveTokentrackerDirs,
  usableHome,
} from './paths.js'

/** What the CLI prints for an unusable HOME: no "pass the path explicitly" hint (the CLI has no such option). */
const CLI_HOME_MESSAGE = 'the home directory is empty or not an absolute path, so tokentracker data cannot be located (set HOME)'
const KEYS = ['HOME', 'USERPROFILE', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR'] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
const mk = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tt-paths-'))
  made.push(d)
  return d
}

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  delete process.env['TOKENTRACKER_CACHE_DIR']
  delete process.env['TOKENTRACKER_CONFIG_DIR']
  process.env['HOME'] = mk()
})

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('paths resolver', () => {
  it('absolute TOKENTRACKER_CACHE_DIR wins over HOME', () => {
    const c = mk()
    process.env['TOKENTRACKER_CACHE_DIR'] = c
    expect(cacheDir()).toBe(resolve(c))
    expect(cacheDirOrNull()).toBe(resolve(c))
    expect(cacheDir()).not.toContain(process.env['HOME'] as string)
  })

  it('without an override the dirs live under HOME', () => {
    const home = process.env['HOME'] as string
    expect(cacheDir()).toBe(join(home, '.cache', 'tokentracker'))
    expect(configDir()).toBe(join(home, '.config', 'tokentracker'))
    expect(resolveTokentrackerDirs()).toEqual({ cacheDir: cacheDir(), configDir: configDir(), homeConfigDir: homeConfigDir() })
  })

  it('empty or blank override is unset, never a relative path', () => {
    const home = process.env['HOME'] as string
    for (const blank of ['', '   ', '\t']) {
      process.env['TOKENTRACKER_CACHE_DIR'] = blank
      process.env['TOKENTRACKER_CONFIG_DIR'] = blank
      expect(cacheDir()).toBe(join(home, '.cache', 'tokentracker'))
      expect(configDir()).toBe(join(home, '.config', 'tokentracker'))
    }
  })

  it('~ and ~/x expand against HOME', () => {
    const home = process.env['HOME'] as string
    process.env['TOKENTRACKER_CACHE_DIR'] = '~'
    expect(cacheDir()).toBe(resolve(home))
    process.env['TOKENTRACKER_CACHE_DIR'] = '~/x/y'
    expect(cacheDir()).toBe(join(home, 'x', 'y'))
    process.env['TOKENTRACKER_CONFIG_DIR'] = '~/cfg/'
    expect(configDir()).toBe(join(home, 'cfg'))
  })

  it('a relative override throws PathEnvError naming the variable', () => {
    for (const bad of ['relative/dir', './here', '~user/x', '../up']) {
      process.env['TOKENTRACKER_CACHE_DIR'] = bad
      expect(() => cacheDir()).toThrow(PathEnvError)
      expect(() => cacheDir()).toThrow(`TOKENTRACKER_CACHE_DIR must be an absolute path or start with ~/ (got "${bad}")`)
    }
    process.env['TOKENTRACKER_CONFIG_DIR'] = 'rel'
    expect(() => configDir()).toThrow('TOKENTRACKER_CONFIG_DIR must be an absolute path or start with ~/ (got "rel")')
  })

  it('an absolute override is normalised (trailing slash, ..)', () => {
    const c = mk()
    process.env['TOKENTRACKER_CACHE_DIR'] = `${c}/a/../b/`
    expect(cacheDir()).toBe(join(c, 'b'))
  })

  it('empty HOME throws HomeUnavailableError unless the override is absolute', () => {
    process.env['HOME'] = ''
    expect(usableHome()).toBeNull()
    expect(() => homeDir('X')).toThrow(HomeUnavailableError)
    expect(() => cacheDir()).toThrow(HomeUnavailableError)
    expect(() => configDir()).toThrow(HomeUnavailableError)
    expect(() => homeConfigDir()).toThrow(HomeUnavailableError)
    expect(cacheDirOrNull()).toBeNull()
    const c = mk()
    process.env['TOKENTRACKER_CACHE_DIR'] = c
    expect(cacheDir()).toBe(resolve(c))
    process.env['TOKENTRACKER_CACHE_DIR'] = '~/x'
    expect(() => cacheDir()).toThrow(HomeUnavailableError)
    expect(new HomeUnavailableError('things').message).toBe('the home directory is empty or not an absolute path, so things cannot be located (set HOME, or pass the path explicitly)')
  })

  it('relative HOME is unusable', () => {
    process.env['HOME'] = 'relative-home'
    expect(usableHome()).toBeNull()
    expect(homeProblem()).toBe(CLI_HOME_MESSAGE)
    expect(() => cacheDir()).toThrow(HomeUnavailableError)
  })

  it('configDir honors TOKENTRACKER_CONFIG_DIR, homeConfigDir ignores it', () => {
    const c = mk()
    process.env['TOKENTRACKER_CONFIG_DIR'] = c
    const home = process.env['HOME'] as string
    expect(configDir()).toBe(resolve(c))
    expect(homeConfigDir()).toBe(join(home, '.config', 'tokentracker'))
  })

  it('cacheDirOrNull/configDirOrNull return null instead of throwing', () => {
    process.env['TOKENTRACKER_CACHE_DIR'] = 'rel'
    process.env['TOKENTRACKER_CONFIG_DIR'] = 'rel'
    expect(cacheDirOrNull()).toBeNull()
    expect(configDirOrNull()).toBeNull()
    process.env['HOME'] = ''
    delete process.env['TOKENTRACKER_CACHE_DIR']
    delete process.env['TOKENTRACKER_CONFIG_DIR']
    expect(cacheDirOrNull()).toBeNull()
    expect(configDirOrNull()).toBeNull()
  })

  it('pathProblem reports HOME first, then an invalid override', () => {
    expect(homeProblem()).toBeUndefined()
    expect(pathProblem()).toBeUndefined()
    process.env['TOKENTRACKER_CACHE_DIR'] = 'rel'
    expect(pathProblem()).toBe('TOKENTRACKER_CACHE_DIR must be an absolute path or start with ~/ (got "rel")')
    process.env['HOME'] = ''
    expect(pathProblem()).toBe(CLI_HOME_MESSAGE)
    delete process.env['TOKENTRACKER_CACHE_DIR']
    process.env['TOKENTRACKER_CONFIG_DIR'] = 'cfg'
    expect(pathProblem()).toBe(CLI_HOME_MESSAGE)
    process.env['HOME'] = mk()
    expect(pathProblem()).toBe('TOKENTRACKER_CONFIG_DIR must be an absolute path or start with ~/ (got "cfg")')
  })
})
