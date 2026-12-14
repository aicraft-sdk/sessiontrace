import { describe, it, expect, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HomeUnavailableError, defaultClaudeMdPath, defaultExcludeContext, defaultRulesDirPath, defaultStorePath, defaultWorklogDeps, loadWorklogDeps } from './deps.js'
import { PathEnvError } from '../paths.js'
import { nodeRecapExec } from './recap-cli.js'
import { excludeContextOf } from './project-root.js'

const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_BUDGET_MS', 'TOKENTRACKER_RECAP_CLI', 'PATH'] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tmpHome(): string {
  const d = mkdtempSync(join(tmpdir(), 'tt-deps-'))
  made.push(d)
  return d
}

describe('defaultWorklogDeps', () => {
  it('every default path follows HOME and TOKENTRACKER_* env', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    const home = tmpHome()
    const claude = tmpHome()
    const cache = tmpHome()
    process.env['HOME'] = home
    process.env['CLAUDE_CONFIG_DIR'] = claude
    process.env['TOKENTRACKER_CACHE_DIR'] = cache
    const d = defaultWorklogDeps()
    expect(d.home).toBe(home)
    expect(d.claudeDir).toBe(claude)
    expect(d.cacheDir).toBe(cache)
    expect(d.excludePaths).toEqual([])
    expect(d.cursorBaseDir).toBe(join(home, '.cursor'))
    expect(d.cursorTrackingDb).toBe(join(home, '.cursor', 'ai-tracking', 'ai-code-tracking.db'))
    expect(d.cursorStateDb.startsWith(home)).toBe(true)
    expect(d.cursorStateDb.endsWith('state.vscdb')).toBe(true)
    expect(d.tmpDirs).toEqual(expect.arrayContaining(['/tmp', '/private/tmp', tmpdir()]))
    expect(typeof d.now()).toBe('number')
  })

  it('without TOKENTRACKER_CACHE_DIR the cache lives under ~/.cache/tokentracker', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    const home = tmpHome()
    process.env['HOME'] = home
    delete process.env['TOKENTRACKER_CACHE_DIR']
    delete process.env['CLAUDE_CONFIG_DIR']
    const d = defaultWorklogDeps()
    expect(d.cacheDir).toBe(join(home, '.cache', 'tokentracker'))
    expect(d.claudeDir).toBe(join(home, '.claude'))
  })

  it('report log path follows TOKENTRACKER_WORKLOG_FILE, then TOKENTRACKER_CONFIG_DIR, then ~/.config/tokentracker', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    const home = tmpHome()
    process.env['HOME'] = home
    delete process.env['TOKENTRACKER_WORKLOG_FILE']
    delete process.env['TOKENTRACKER_CONFIG_DIR']
    expect(defaultWorklogDeps().reportLogFile).toBe(join(home, '.config', 'tokentracker', 'worklog', 'events.jsonl'))
    const cfg = tmpHome()
    process.env['TOKENTRACKER_CONFIG_DIR'] = cfg
    expect(defaultWorklogDeps().reportLogFile).toBe(join(cfg, 'worklog', 'events.jsonl'))
    const file = join(tmpHome(), 'e.jsonl')
    process.env['TOKENTRACKER_WORKLOG_FILE'] = file
    expect(defaultWorklogDeps().reportLogFile).toBe(file)
  })

  it('defaultExcludeContext is the exclusion context of the default deps (one source of truth for the CLI warning and the service)', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    const home = tmpHome()
    const cache = tmpHome()
    process.env['HOME'] = home
    process.env['TOKENTRACKER_CACHE_DIR'] = cache
    const ctx = defaultExcludeContext()
    expect(ctx).toEqual(excludeContextOf(defaultWorklogDeps()))
    expect(ctx).toEqual({ home, tmpDirs: defaultWorklogDeps().tmpDirs, recapCwd: join(cache, 'worklog-recap-cwd'), extra: [] })
  })

  it('defaultStorePath honors TOKENTRACKER_WORKLOG_FILE then TOKENTRACKER_CONFIG_DIR and equals deps.reportLogFile', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    const home = tmpHome()
    process.env['HOME'] = home
    delete process.env['TOKENTRACKER_WORKLOG_FILE']
    delete process.env['TOKENTRACKER_CONFIG_DIR']
    expect(defaultStorePath()).toBe(join(home, '.config', 'tokentracker', 'worklog', 'events.jsonl'))
    const cfg = tmpHome()
    process.env['TOKENTRACKER_CONFIG_DIR'] = cfg
    expect(defaultStorePath()).toBe(join(cfg, 'worklog', 'events.jsonl'))
    const file = join(tmpHome(), 'e.jsonl')
    process.env['TOKENTRACKER_WORKLOG_FILE'] = file
    expect(defaultStorePath()).toBe(file)
    expect(defaultStorePath()).toBe(defaultWorklogDeps().reportLogFile)
  })

  it('TOKENTRACKER_WORKLOG_BUDGET_MS sets the inline read budget (a diagnostics seam); anything but a whole number of ms is ignored', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env['HOME'] = tmpHome()
    delete process.env['TOKENTRACKER_WORKLOG_BUDGET_MS']
    expect(defaultWorklogDeps().inlineBudgetMs).toBeUndefined()
    for (const [raw, want] of [['0', 0], ['50', 50], ['3000', 3000]] as const) {
      process.env['TOKENTRACKER_WORKLOG_BUDGET_MS'] = raw
      expect(defaultWorklogDeps().inlineBudgetMs, raw).toBe(want)
    }
    for (const bad of ['', '-1', '1.5', 'abc', '5s', ' 7']) {
      process.env['TOKENTRACKER_WORKLOG_BUDGET_MS'] = bad
      expect(defaultWorklogDeps().inlineBudgetMs, JSON.stringify(bad)).toBeUndefined()
    }
  })

  function fakeBin(name: string): string {
    const dir = tmpHome()
    writeFileSync(join(dir, name), '#!/bin/sh\n')
    chmodSync(join(dir, name), 0o755)
    return dir
  }

  it('recap fields: CLI detected from PATH (no spawn), env beats config, cwd under the cache dir, real executor', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env['HOME'] = tmpHome()
    const cache = tmpHome()
    process.env['TOKENTRACKER_CACHE_DIR'] = cache
    delete process.env['TOKENTRACKER_RECAP_CLI']
    process.env['PATH'] = fakeBin('cursor-agent')
    const d = defaultWorklogDeps()
    expect(d.recapCli).toBe('cursor-agent')
    expect(d.recapCwd).toBe(join(cache, 'worklog-recap-cwd'))
    expect(d.recapExec).toBe(nodeRecapExec)
    expect(d.recapModel).toBeUndefined()
    process.env['PATH'] = [fakeBin('claude'), process.env['PATH']].join(':')
    expect(defaultWorklogDeps().recapCli).toBe('claude')
    expect(defaultWorklogDeps({ recapCli: 'cursor-agent' }).recapCli).toBe('cursor-agent')
    expect(defaultWorklogDeps({ recapCli: 'off' }).recapCli).toBeNull()
    process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
    expect(defaultWorklogDeps({ recapCli: 'claude' }).recapCli).toBeNull()
    process.env['PATH'] = '/nonexistent'
    delete process.env['TOKENTRACKER_RECAP_CLI']
    expect(defaultWorklogDeps().recapCli).toBeNull()
  })

  it('config worklog section: excludePaths and recapModel are used, junk is ignored', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env['HOME'] = tmpHome()
    process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
    expect(defaultWorklogDeps({ excludePaths: ['/work/secret'], recapModel: 'sonnet' })).toMatchObject({ excludePaths: ['/work/secret'], recapModel: 'sonnet' })
    expect(defaultExcludeContext().extra).toEqual([])
    const junk = { excludePaths: ['/ok', 5, '', null], recapModel: '--dangerous' } as unknown as Parameters<typeof defaultWorklogDeps>[0]
    const d = defaultWorklogDeps(junk)
    expect(d.excludePaths).toEqual(['/ok'])
    expect(d.recapModel).toBeUndefined()
    expect(defaultWorklogDeps('nope' as unknown as Parameters<typeof defaultWorklogDeps>[0]).excludePaths).toEqual([])
    expect(defaultWorklogDeps().excludePaths).toEqual([])
  })

  it('loadWorklogDeps reads config.json once from HOME', async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    const home = tmpHome()
    process.env['HOME'] = home
    process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
    mkdirSync(join(home, '.config', 'tokentracker'), { recursive: true })
    writeFileSync(join(home, '.config', 'tokentracker', 'config.json'), JSON.stringify({ worklog: { excludePaths: ['/from/config'], recapModel: 'haiku-x' } }))
    const d = await loadWorklogDeps()
    expect(d.excludePaths).toEqual(['/from/config'])
    expect(d.recapModel).toBe('haiku-x')
    expect(d.recapCli).toBeNull()
  })

  it('loadWorklogDeps refuses a relative TOKENTRACKER_CACHE_DIR or TOKENTRACKER_CONFIG_DIR', async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env['HOME'] = tmpHome()
    process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
    delete process.env['TOKENTRACKER_CONFIG_DIR']
    process.env['TOKENTRACKER_CACHE_DIR'] = 'relative/cache'
    await expect(loadWorklogDeps()).rejects.toThrow(PathEnvError)
    await expect(loadWorklogDeps()).rejects.toThrow('TOKENTRACKER_CACHE_DIR must be an absolute path or start with ~/ (got "relative/cache")')
    delete process.env['TOKENTRACKER_CACHE_DIR']
    process.env['TOKENTRACKER_CONFIG_DIR'] = 'rel-config'
    await expect(loadWorklogDeps()).rejects.toThrow(PathEnvError)
  })

  it('log init defaults refuse a relative HOME', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env['HOME'] = 'relative-home'
    delete process.env['CLAUDE_CONFIG_DIR']
    expect(() => defaultClaudeMdPath()).toThrow(HomeUnavailableError)
    expect(() => defaultRulesDirPath()).toThrow(HomeUnavailableError)
  })

  it('the default deps never throw: an unusable HOME gives empty paths that only the log command reaches', () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    process.env['HOME'] = ''
    delete process.env['TOKENTRACKER_CACHE_DIR']
    delete process.env['TOKENTRACKER_CONFIG_DIR']
    delete process.env['TOKENTRACKER_WORKLOG_FILE']
    const d = defaultWorklogDeps()
    expect([d.home, d.cacheDir, d.recapCwd, d.reportLogFile]).toEqual(['', '', '', ''])
  })
})
