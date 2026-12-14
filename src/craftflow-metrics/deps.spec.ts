import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isInside } from '../__fixtures__/worklog/fs-recorder.js'

// A decoy HOME holds a config.json with a craftflowMetrics section; the recorder shows whether it was read.
const fsAccess = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('fs', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs')>(), fsAccess.paths))
vi.mock('fs/promises', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs/promises')>(), fsAccess.paths))

const KEYS = ['HOME', 'TOKENTRACKER_CRAFTFLOW_ROOTS', 'TOKENTRACKER_CRAFTFLOW_EXCLUDE'] as const
const saved: Record<string, string | undefined> = {}
let home: string
let readCraftflowEnv: typeof import('./deps.js').readCraftflowEnv
let loadCraftflowConfig: typeof import('./deps.js').loadCraftflowConfig

const configPath = (): string => join(home, '.config', 'tokentracker', 'config.json')
const readConfigFile = (): boolean => fsAccess.paths.some((p) => isInside(p, join(home, '.config')))

function writeConfig(section: unknown): void {
  mkdirSync(join(home, '.config', 'tokentracker'), { recursive: true })
  writeFileSync(configPath(), JSON.stringify({ craftflowMetrics: section }))
}

beforeAll(async () => {
  for (const k of KEYS) saved[k] = process.env[k]
  home = mkdtempSync(join(tmpdir(), 'tt-cfm-home-'))
  process.env['HOME'] = home
  ;({ readCraftflowEnv, loadCraftflowConfig } = await import('./deps.js'))
})
afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  rmSync(home, { recursive: true, force: true })
})
beforeEach(() => {
  fsAccess.paths.length = 0
  delete process.env['TOKENTRACKER_CRAFTFLOW_ROOTS']
  delete process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE']
  rmSync(join(home, '.config'), { recursive: true, force: true })
})

describe('readCraftflowEnv', () => {
  it('reports only the variables that are set, an empty string included', () => {
    expect(readCraftflowEnv()).toEqual({})
    process.env['TOKENTRACKER_CRAFTFLOW_EXCLUDE'] = ''
    expect(readCraftflowEnv()).toEqual({ exclude: '' })
    process.env['TOKENTRACKER_CRAFTFLOW_ROOTS'] = '/x:/y'
    expect(readCraftflowEnv()).toEqual({ roots: '/x:/y', exclude: '' })
  })
})

describe('loadCraftflowConfig', () => {
  it('returns the craftflowMetrics section as written, so roots.ts can report what it ignores', async () => {
    writeConfig({ scanRoots: ['/a', '', 5], exclude: ['/b'], extra: 1 })
    expect(await loadCraftflowConfig({})).toEqual({ scanRoots: ['/a', '', 5], exclude: ['/b'], extra: 1 })
  })

  it('a missing section or file gives undefined; a wrong shape is passed through untouched', async () => {
    expect(await loadCraftflowConfig({})).toBeUndefined()
    writeConfig('nope')
    expect(await loadCraftflowConfig({})).toBe('nope')
    writeConfig({ scanRoots: 'nope' })
    expect(await loadCraftflowConfig({})).toEqual({ scanRoots: 'nope' })
  })

  it('config.json is not opened when env names the roots and defines the exclude list', async () => {
    writeConfig({ scanRoots: ['/a'], exclude: ['/b'] })
    fsAccess.paths.length = 0
    expect(await loadCraftflowConfig({ roots: '/r', exclude: '' })).toBeUndefined()
    expect(readConfigFile()).toBe(false)
  })

  it('config.json is read when env leaves the roots or the exclude list open', async () => {
    writeConfig({ scanRoots: ['/a'] })
    expect(await loadCraftflowConfig({ roots: '/r' })).toEqual({ scanRoots: ['/a'] })
    expect(readConfigFile()).toBe(true)
    fsAccess.paths.length = 0
    expect(await loadCraftflowConfig({ exclude: '/e' })).toEqual({ scanRoots: ['/a'] })
    expect(readConfigFile()).toBe(true)
  })

  it('an empty HOME never reads a config relative to the working directory', async () => {
    process.env['HOME'] = ''
    try {
      fsAccess.paths.length = 0
      expect(await loadCraftflowConfig({})).toBeUndefined()
      expect(fsAccess.paths).toEqual([])
    } finally {
      process.env['HOME'] = home
    }
  })
})
