import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canReadProjectFolders, projectFoldersSetting, resetProjectFoldersCache, setReadProjectFolders } from './project-folders.js'
import { defaultProbe, resolveProjectRoot } from './worklog/project-root.js'

let home = ''
const saved = { HOME: process.env['HOME'], env: process.env['TOKENTRACKER_READ_PROJECT_FOLDERS'] }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'st-folders-'))
  process.env['HOME'] = home
  delete process.env['TOKENTRACKER_READ_PROJECT_FOLDERS']
  resetProjectFoldersCache()
})
afterEach(() => {
  process.env['HOME'] = saved.HOME
  if (saved.env === undefined) delete process.env['TOKENTRACKER_READ_PROJECT_FOLDERS']
  else process.env['TOKENTRACKER_READ_PROJECT_FOLDERS'] = saved.env
  resetProjectFoldersCache()
  rmSync(home, { recursive: true, force: true })
})

describe('project folders setting', () => {
  it('is off by default, and then the probe opens nothing', () => {
    expect(projectFoldersSetting()).toEqual({ enabled: false, setBy: null })
    const repo = join(home, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(repo, 'sub'))
    expect(defaultProbe.stat(join(repo, '.git'))).toBeNull()
    expect(resolveProjectRoot(join(repo, 'sub')).path).toBe(join(repo, 'sub'))
  })

  it('the Settings toggle saves projectFolders.read and takes effect at once', async () => {
    const repo = join(home, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(repo, 'sub'))
    expect(await setReadProjectFolders(true)).toEqual({ enabled: true, setBy: 'setting' })
    expect(JSON.parse(readFileSync(join(home, '.config', 'sessiontrace', 'config.json'), 'utf8')).projectFolders).toEqual({ read: true })
    expect(canReadProjectFolders()).toBe(true)
    expect(resolveProjectRoot(join(repo, 'sub')).path).toBe(repo)
    await setReadProjectFolders(false)
    expect(canReadProjectFolders()).toBe(false)
  })

  it('the env variable wins over the saved setting', () => {
    mkdirSync(join(home, '.config', 'sessiontrace'), { recursive: true })
    writeFileSync(join(home, '.config', 'sessiontrace', 'config.json'), JSON.stringify({ projectFolders: { read: true } }))
    process.env['TOKENTRACKER_READ_PROJECT_FOLDERS'] = '0'
    expect(projectFoldersSetting()).toEqual({ enabled: false, setBy: 'env' })
  })

  it('a broken config.json means off, never a crash', () => {
    mkdirSync(join(home, '.config', 'sessiontrace'), { recursive: true })
    writeFileSync(join(home, '.config', 'sessiontrace', 'config.json'), '{nope')
    expect(canReadProjectFolders()).toBe(false)
  })
})
