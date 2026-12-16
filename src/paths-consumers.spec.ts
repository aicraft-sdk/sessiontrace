import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from './__fixtures__/worklog/fixture-deps.js'
import type { CapturedAnthropicRequest } from './proxy/analyze.js'
import type { ProxyServerHandle } from './proxy/server.js'

// Every tokentracker-owned cache and config path goes through paths.ts. HOME here is a DECOY: anything that still
// builds its path from homedir() lands in the decoy and fails the assertions. The real fs is used on purpose (the
// spec exercises the real code path); the only stubs are the network (fetch) and the summary CLI (child_process).
vi.mock('child_process', () => ({
  execFile: vi.fn((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => cb(null, 'a summary\n', '')),
}))

const ENV_KEYS = ['SESSIONTRACE_PRICING_REFRESH', 'HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
const mk = (prefix = 'tt-pc-'): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

let models: typeof import('./models.js')
let currency: typeof import('./currency.js')
let cursorCache: typeof import('./cursor-cache.js')
let daily: typeof import('./daily-cache.js')
let summary: typeof import('./ai/summary.js')
let proxyCmd: typeof import('./commands/proxy.js')
let tokenConstants: typeof import('./token-constants.js')
let alertRules: typeof import('./alerts/rules.js')
let sessionStore: typeof import('./metadata/store.js')
let config: typeof import('./config.js')
let doctor: typeof import('./commands/doctor.js')
let paths: typeof import('./paths.js')
let settingsWriter: typeof import('./optimize/settings-writer.js')
let initHooks: typeof import('./commands/init-hooks.js')
let timelineStore: typeof import('./timeline/store.js')
let indexDb: typeof import('./timeline/index/db.js')
let craftflowDeps: typeof import('./craftflow-metrics/deps.js')

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  // These specs cover the downloaded price list (opt-in since the list is bundled): turn the download on.
  process.env['SESSIONTRACE_PRICING_REFRESH'] = '1'
  process.env['HOME'] = mk('tt-pc-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mk('tt-pc-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mk('tt-pc-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mk('tt-pc-claude-')
  isolateDataPathEnv(mk)
  models = await import('./models.js')
  currency = await import('./currency.js')
  cursorCache = await import('./cursor-cache.js')
  daily = await import('./daily-cache.js')
  summary = await import('./ai/summary.js')
  proxyCmd = await import('./commands/proxy.js')
  tokenConstants = await import('./token-constants.js')
  alertRules = await import('./alerts/rules.js')
  sessionStore = await import('./metadata/store.js')
  config = await import('./config.js')
  doctor = await import('./commands/doctor.js')
  paths = await import('./paths.js')
  settingsWriter = await import('./optimize/settings-writer.js')
  initHooks = await import('./commands/init-hooks.js')
  timelineStore = await import('./timeline/store.js')
  indexDb = await import('./timeline/index/db.js')
  craftflowDeps = await import('./craftflow-metrics/deps.js')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function stubNetwork(code: string, rate: number): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes('frankfurter')) return new Response(JSON.stringify({ rates: { [code]: rate } }))
      return new Response(JSON.stringify({ 'fetched-model': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } }))
    }),
  )
}

const captured: CapturedAnthropicRequest = {
  model: 'claude-sonnet-4-5',
  system: [{ type: 'text', text: 'You are Claude Code, a helpful CLI assistant for engineering tasks.' }],
  tools: [{ name: 'Bash', description: 'Executes a bash command', input_schema: { type: 'object' } }],
  messages: [{ role: 'user', content: 'hello' }],
}

function fakeHandle(): ProxyServerHandle {
  return { server: {} as ProxyServerHandle['server'], port: 7979, getCapturedRequests: () => [captured], close: vi.fn(async () => {}) }
}

/** A path under a temp dir that exists (the Cursor cache only stats it). */
function fakeDb(): string {
  const dir = mk('tt-pc-db-')
  const file = join(dir, 'state.vscdb')
  writeFileSync(file, 'x')
  return file
}

describe('cache consumers follow paths.ts', () => {
  it('pricing, exchange rate, Cursor results, daily cache, summaries, calibration and the proxy report write only under TOKENTRACKER_CACHE_DIR', async () => {
    const decoy = mk('tt-pc-decoy-')
    const cache = mk('tt-pc-over-')
    process.env['HOME'] = decoy
    process.env['TOKENTRACKER_CACHE_DIR'] = cache
    stubNetwork('EUR', 0.9)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await models.loadPricing()
    await currency.switchCurrency('EUR')
    await cursorCache.writeCachedResults(fakeDb(), [], '2026-01-01')
    await daily.saveDailyCache(await daily.loadDailyCache())
    await summary.generateSummary('claude', 'sess-1', [])
    const result = await proxyCmd.runProxyCommand({}, { start: async () => fakeHandle(), waitForStop: async () => {} })

    expect(result).not.toBeNull()
    expect(readdirSync(decoy)).toEqual([])
    expect(readdirSync(cache).sort()).toEqual([
      'cursor-results.json',
      'daily-cache.json',
      'exchange-rate.json',
      'litellm-pricing.json',
      'proxy-report.md',
      'summaries',
      'token-calibration.json',
    ])
    expect(readdirSync(join(cache, 'summaries'))).toEqual(['sess-1.md'])
  })

  it('empty HOME and no override: no cache path is touched, fetched pricing and rate are still used, daily cache loads empty and saves nothing, calibration loads defaults', async () => {
    const cwdBefore = readdirSync(process.cwd()).sort()
    process.env['HOME'] = ''
    delete process.env['TOKENTRACKER_CACHE_DIR']
    stubNetwork('GBP', 0.8)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await models.loadPricing()
    await currency.switchCurrency('GBP')
    expect(models.getModelCosts('fetched-model')).toEqual(expect.objectContaining({ inputCostPerToken: 1e-6, outputCostPerToken: 2e-6 }))
    expect(currency.getCurrency().rate).toBe(0.8)

    expect(await cursorCache.readCachedResults(fakeDb(), '2026-01-01')).toBeNull()
    await cursorCache.writeCachedResults(fakeDb(), [], '2026-01-01')

    const empty = await daily.loadDailyCache()
    expect(empty).toEqual({ version: daily.DAILY_CACHE_VERSION, lastComputedDate: null, days: [] })
    await expect(daily.saveDailyCache(empty)).resolves.toBeUndefined()

    expect(await summary.getCachedSummary('sess-1')).toBeNull()
    await expect(summary.generateSummary('claude', 'sess-1', [])).resolves.toBe('a summary')

    expect(tokenConstants.loadTokenConstants()).toEqual(tokenConstants.DEFAULT_TOKEN_CONSTANTS)
    const result = await proxyCmd.runProxyCommand({}, { start: async () => fakeHandle(), waitForStop: async () => {} })
    expect(result).toBeNull()
    expect(stderr.mock.calls.map((c) => String(c[0])).some((l) => l.includes('failed to write report/calibration'))).toBe(true)

    expect(readdirSync(process.cwd()).sort()).toEqual(cwdBefore)
  })
})

describe('config consumers follow paths.ts', () => {
  it('TOKENTRACKER_CONFIG_DIR="" resolves alerts and sessions under HOME, absolute', () => {
    const home = mk('tt-pc-home-')
    process.env['HOME'] = home
    process.env['TOKENTRACKER_CONFIG_DIR'] = ''
    expect(alertRules.getAlertsPath()).toBe(join(home, '.config', 'sessiontrace', 'alerts.json'))
    expect(sessionStore.getMetadataPath()).toBe(join(home, '.config', 'sessiontrace', 'sessions.json'))
    process.env['TOKENTRACKER_CONFIG_DIR'] = '~/cfg'
    expect(alertRules.getAlertsPath()).toBe(join(home, 'cfg', 'alerts.json'))
  })

  it('config.json follows HOME, not TOKENTRACKER_CONFIG_DIR', async () => {
    const home = mk('tt-pc-home-')
    const other = mk('tt-pc-cfg-')
    process.env['HOME'] = home
    process.env['TOKENTRACKER_CONFIG_DIR'] = other
    await config.saveConfig({ currency: { code: 'EUR' } })
    expect(readdirSync(other)).toEqual([])
    expect(readdirSync(join(home, '.config', 'sessiontrace'))).toEqual(['config.json'])
    expect(await config.readConfig()).toEqual({ currency: { code: 'EUR' } })
  })

  it('readConfig() with an empty HOME returns {} and saveConfig throws HomeUnavailableError without writing', async () => {
    const cwdBefore = readdirSync(process.cwd()).sort()
    process.env['HOME'] = ''
    delete process.env['TOKENTRACKER_CONFIG_DIR']
    expect(await config.readConfig()).toEqual({})
    await expect(config.saveConfig({ currency: { code: 'EUR' } })).rejects.toBeInstanceOf(paths.HomeUnavailableError)
    expect(readdirSync(process.cwd()).sort()).toEqual(cwdBefore)
  })

  it('doctor checks the resolved cache dir and config path', async () => {
    const home = mk('tt-pc-home-')
    const cache = mk('tt-pc-over-')
    writeFileSync(join(cache, 'litellm-pricing.json'), '{}')
    process.env['HOME'] = home
    process.env['TOKENTRACKER_CACHE_DIR'] = cache
    expect(await doctor.checkPricingCache()).toEqual({ name: 'pricing cache fresh (< 24h)', status: 'PASS', hint: `1 fresh cache file(s) in ${cache}` })

    mkdirSync(join(home, '.config', 'sessiontrace'), { recursive: true })
    writeFileSync(join(home, '.config', 'sessiontrace', 'config.json'), '{ not json')
    const bad = await doctor.checkConfigReadable()
    expect(bad.status).toBe('FAIL')
    expect(bad.hint).toContain(join(home, '.config', 'sessiontrace', 'config.json'))

    process.env['HOME'] = ''
    delete process.env['TOKENTRACKER_CACHE_DIR']
    expect(await doctor.checkPricingCache()).toEqual({ name: 'pricing cache fresh (< 24h)', status: 'WARN', hint: 'cache dir unavailable (the home directory is empty or not an absolute path and TOKENTRACKER_CACHE_DIR is not set)' })
    expect(await doctor.checkConfigReadable()).toEqual({ name: 'config.json readable and valid', status: 'PASS', hint: 'Config file not present (optional)' })
    expect(existsSync(join(process.cwd(), '.config'))).toBe(false)
  })
})

describe('writers into another tool home directory', () => {
  it('writers into ~/.claude and ~/.cursor throw HomeUnavailableError on an empty HOME', async () => {
    const dataKeys = ['TOKENTRACKER_TIMELINE_DIR', 'TOKENTRACKER_INDEX_DB', 'SESSIONTRACE_TIMELINE_DIR', 'SESSIONTRACE_INDEX_DB'] as const
    const before = Object.fromEntries(dataKeys.map((k) => [k, process.env[k]]))
    const home = mk('tt-pc-home-')
    try {
      for (const k of dataKeys) delete process.env[k]
      process.env['HOME'] = home
      expect(settingsWriter.defaultSettingsPath()).toBe(join(home, '.claude', 'settings.json'))
      expect(initHooks.claudeHookProvider.resolveSettingsPath('user')).toBe(join(home, '.claude', 'settings.json'))
      expect(initHooks.cursorHookProvider.resolveSettingsPath('user')).toBe(join(home, '.cursor', 'hooks.json'))
      expect(timelineStore.defaultTimelineDir()).toBe(join(home, '.claude', 'state', 'context-timeline', 'events'))
      expect(indexDb.defaultIndexDbPath()).toBe(join(home, '.claude', 'state', 'context-timeline', 'index.sqlite'))

      process.env['HOME'] = ''
      expect(() => settingsWriter.defaultSettingsPath()).toThrow(paths.HomeUnavailableError)
      expect(() => initHooks.claudeHookProvider.resolveSettingsPath('user')).toThrow(paths.HomeUnavailableError)
      expect(() => initHooks.cursorHookProvider.resolveSettingsPath('user')).toThrow(paths.HomeUnavailableError)
      expect(() => timelineStore.defaultTimelineDir()).toThrow(paths.HomeUnavailableError)
      expect(() => indexDb.defaultIndexDbPath()).toThrow(paths.HomeUnavailableError)
      // Project scope never needs HOME.
      expect(initHooks.claudeHookProvider.resolveSettingsPath('project')).toBe(join(process.cwd(), '.claude', 'settings.json'))
      // The Craftflow view reads no config at all without a usable home.
      expect(await craftflowDeps.loadCraftflowConfig({})).toBeUndefined()
      process.env['HOME'] = 'relative-home'
      expect(await craftflowDeps.loadCraftflowConfig({})).toBeUndefined()
    } finally {
      for (const k of dataKeys) {
        if (before[k] === undefined) delete process.env[k]
        else process.env[k] = before[k]
      }
    }
  })
})
