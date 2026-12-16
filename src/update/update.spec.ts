import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, sep } from 'path'
import { compareVersions, currentVersion, isValidVersion } from './version.js'
import { describeInstall } from './install.js'
import { CHECK_EVERY_MS, envDisablesCheck, getUpdateState, type UpdateCheckDeps } from './check.js'

describe('versions', () => {
  it('reads its own package.json', () => {
    expect(isValidVersion(currentVersion())).toBe(true)
  })
  it('accepts only plain versions (they reach npm as an argument)', () => {
    for (const v of ['1.2.3', '0.5.0-rc.1', '10.0.0']) expect(isValidVersion(v)).toBe(true)
    for (const v of ['latest', '1.2', '1.2.3 && rm -rf /', '1.2.3;x', '', ' 1.2.3', '^1.2.3', null, 3]) expect(isValidVersion(v)).toBe(false)
  })
  it('compares numerically, a prerelease before its release', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0', '1.0.0-rc.1')).toBeGreaterThan(0)
    expect(compareVersions('0.4.0', '0.5.0')).toBeLessThan(0)
  })
})

describe('describeInstall', () => {
  const root = `${sep}usr${sep}local${sep}lib${sep}node_modules`
  const cli = join(root, 'sessiontrace', 'cli.js')
  it('the Mac app updates itself', () => {
    const i = describeInstall({ app: true, cliPath: cli, npmRoot: root, npmWritable: true })
    expect(i).toMatchObject({ kind: 'app', canUpdate: false, command: null })
  })
  it('a writable global npm install can update itself', () => {
    expect(describeInstall({ app: false, cliPath: cli, npmRoot: root, npmWritable: true })).toMatchObject({ kind: 'npm-global', canUpdate: true })
  })
  it('a root-owned global npm install gets the sudo command', () => {
    const i = describeInstall({ app: false, cliPath: cli, npmRoot: root, npmWritable: false })
    expect(i).toMatchObject({ kind: 'npm-global', canUpdate: false, command: 'sudo npm install -g sessiontrace@latest' })
  })
  it('npx, pnpm and anything else get a command', () => {
    expect(describeInstall({ app: false, cliPath: join(sep + 'h', '.npm', '_npx', 'ab', 'node_modules', 'sessiontrace', 'cli.js'), npmRoot: root, npmWritable: true }).kind).toBe('npx')
    expect(describeInstall({ app: false, cliPath: join(sep + 'h', 'Library', 'pnpm', 'global', '5', 'node_modules', 'sessiontrace', 'cli.js'), npmRoot: root, npmWritable: true }))
      .toMatchObject({ kind: 'pnpm', canUpdate: false, command: 'pnpm add -g sessiontrace@latest' })
    expect(describeInstall({ app: false, cliPath: join(sep + 'src', 'sessiontrace', 'dist', 'cli.js'), npmRoot: root, npmWritable: true }))
      .toMatchObject({ kind: 'other', canUpdate: false })
    // A folder that only starts with the package name is not the package.
    expect(describeInstall({ app: false, cliPath: join(root, 'sessiontrace-fork', 'cli.js'), npmRoot: root, npmWritable: true }).kind).toBe('other')
  })
})

describe('getUpdateState', () => {
  function deps(over: Partial<UpdateCheckDeps> = {}): UpdateCheckDeps & { fetchLatest: ReturnType<typeof vi.fn> } {
    const dir = mkdtempSync(join(tmpdir(), 'st-update-'))
    const d = {
      fetchLatest: vi.fn(async () => '0.5.1'),
      now: () => Date.parse('2026-12-16T10:00:00Z'),
      cacheFile: () => join(dir, 'update-check.json'),
      readEnabled: async () => ({ enabled: true, disabledBy: null as null }),
      current: () => '0.5.0',
      ...over,
    }
    return d as never
  }

  it('never: no network, nothing known yet', async () => {
    const d = deps()
    const s = await getUpdateState('never', d)
    expect(d.fetchLatest).not.toHaveBeenCalled()
    expect(s).toMatchObject({ current: '0.5.0', latest: null, available: false, checkedAt: null })
  })

  it('ifStale checks once, then answers from the cache for a day', async () => {
    const d = deps()
    expect(await getUpdateState('ifStale', d)).toMatchObject({ latest: '0.5.1', available: true })
    expect(JSON.parse(readFileSync(d.cacheFile() as string, 'utf8'))).toMatchObject({ latest: '0.5.1' })
    await getUpdateState('ifStale', d)
    expect(d.fetchLatest).toHaveBeenCalledTimes(1)
    const later = { ...d, now: () => d.now() + CHECK_EVERY_MS }
    await getUpdateState('ifStale', later)
    expect(d.fetchLatest).toHaveBeenCalledTimes(2)
  })

  it('ifStale makes no call when the check is off; always (Check Now) still does', async () => {
    const d = deps({ readEnabled: async () => ({ enabled: false, disabledBy: 'setting' }) })
    expect(await getUpdateState('ifStale', d)).toMatchObject({ enabled: false, disabledBy: 'setting', latest: null })
    expect(d.fetchLatest).not.toHaveBeenCalled()
    expect(await getUpdateState('always', d)).toMatchObject({ latest: '0.5.1' })
  })

  it('a failed check reports and keeps the last answer', async () => {
    const d = deps()
    writeFileSync(d.cacheFile() as string, JSON.stringify({ latest: '0.5.0', checkedAt: '2026-12-01T00:00:00Z' }))
    d.fetchLatest.mockRejectedValueOnce(new Error('offline'))
    const s = await getUpdateState('always', d)
    expect(s).toMatchObject({ latest: '0.5.0', available: false, error: 'could not check for updates: offline' })
  })

  it('ignores a broken cache file', async () => {
    const d = deps()
    writeFileSync(d.cacheFile() as string, '{"latest":"x; rm","checkedAt":"no"}')
    expect(await getUpdateState('never', d)).toMatchObject({ latest: null })
  })

  it('SESSIONTRACE_NO_UPDATE_CHECK turns it off', () => {
    expect(envDisablesCheck({ SESSIONTRACE_NO_UPDATE_CHECK: '1' })).toBe(true)
    expect(envDisablesCheck({ SESSIONTRACE_NO_UPDATE_CHECK: '0' })).toBe(false)
    expect(envDisablesCheck({})).toBe(false)
  })
})
