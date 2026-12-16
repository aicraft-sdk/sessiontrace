// Where model prices come from (David, 2026-12-16: "bundle + optional refresh"): the list bundled with the release is
// used offline and nothing is downloaded by default; a download happens only when turned on (config or env) or asked
// for, and a downloaded list is used while it is newer than the bundled one. Modules are re-imported per test
// (vi.resetModules): the loaded prices are module state.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from './__fixtures__/worklog/fixture-deps.js'
import { PRICING_SNAPSHOT_JSON } from './pricing-snapshot.js'

const ENV_KEYS = ['SESSIONTRACE_PRICING_REFRESH', 'TOKENTRACKER_PRICING_REFRESH', 'HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
const mk = (prefix = 'st-price-'): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}
const SNAP = JSON.parse(PRICING_SNAPSHOT_JSON) as { generatedAt: string; models: Record<string, number[]> }
const SNAP_AT = Date.parse(SNAP.generatedAt)

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['CLAUDE_CONFIG_DIR'] = mk()
  isolateDataPathEnv(mk)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  delete process.env['SESSIONTRACE_PRICING_REFRESH']
  delete process.env['TOKENTRACKER_PRICING_REFRESH']
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

/** A fresh HOME and cache dir, optionally with a downloaded list of the given age, and a fetch that must not run unless allowed. */
async function setup(opts: { cachedAt?: number; config?: object } = {}) {
  const home = mk()
  const cache = mk()
  process.env['HOME'] = home
  process.env['TOKENTRACKER_CACHE_DIR'] = cache
  process.env['TOKENTRACKER_CONFIG_DIR'] = mk()
  if (opts.config) {
    mkdirSync(join(home, '.config', 'sessiontrace'), { recursive: true })
    writeFileSync(join(home, '.config', 'sessiontrace', 'config.json'), JSON.stringify(opts.config))
  }
  if (opts.cachedAt !== undefined) {
    const costs = { inputCostPerToken: 7e-6, outputCostPerToken: 8e-6, cacheWriteCostPerToken: 9e-6, cacheReadCostPerToken: 1e-7, webSearchCostPerRequest: 0.01, fastMultiplier: 1 }
    writeFileSync(join(cache, 'litellm-pricing.json'), JSON.stringify({ timestamp: opts.cachedAt, data: { 'downloaded-model': costs } }))
  }
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ 'fetched-model': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } })))
  vi.stubGlobal('fetch', fetchMock)
  vi.resetModules()
  const models = await import('./models.js')
  return { models, fetchMock, home, cache }
}

describe('the bundled list', () => {
  it('parses, is large, and can sit in a template string', () => {
    expect(Number.isFinite(SNAP_AT)).toBe(true)
    expect(Object.keys(SNAP.models).length).toBeGreaterThan(500)
    expect(PRICING_SNAPSHOT_JSON.includes('`')).toBe(false)
    for (const row of Object.values(SNAP.models)) {
      expect(row.length === 4 || row.length === 5).toBe(true)
      expect(row.every((n) => typeof n === 'number' && n >= 0)).toBe(true)
    }
  })

  it('is used by default: no download, current Claude models priced', async () => {
    const { models, fetchMock } = await setup()
    await models.loadPricing()
    expect(fetchMock).not.toHaveBeenCalled()
    const info = await models.getPricingInfo()
    expect(info).toMatchObject({ source: 'bundled', refresh: { enabled: false, setBy: null } })
    expect(info.asOf).toBe(new Date(SNAP_AT).toISOString())
    expect(models.getModelCosts('claude-sonnet-4-5')?.inputCostPerToken).toBe(3e-6)
  })
})

describe('a downloaded list', () => {
  it('is used, without downloading again, while it is newer than the bundled one', async () => {
    const { models, fetchMock } = await setup({ cachedAt: SNAP_AT + 1000 })
    await models.loadPricing()
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await models.getPricingInfo()).source).toBe('downloaded')
    expect(models.getModelCosts('downloaded-model')?.inputCostPerToken).toBe(7e-6)
  })

  it('is ignored once a release bundles newer prices', async () => {
    const { models, fetchMock } = await setup({ cachedAt: SNAP_AT - 1000 })
    await models.loadPricing()
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await models.getPricingInfo()).source).toBe('bundled')
    expect(models.getModelCosts('downloaded-model')).toBeNull()
  })
})

describe('the daily download (opt-in)', () => {
  it('runs when config.json turns it on and the last download is a day old', async () => {
    const { models, fetchMock, cache } = await setup({ config: { pricing: { refresh: true } }, cachedAt: Date.now() - 25 * 3600_000 })
    await models.loadPricing()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(models.getModelCosts('fetched-model')?.inputCostPerToken).toBe(1e-6)
    expect(JSON.parse(readFileSync(join(cache, 'litellm-pricing.json'), 'utf8')).data['fetched-model']).toBeTruthy()
    expect((await models.getPricingInfo()).refresh).toEqual({ enabled: true, setBy: 'setting' })
  })

  it('does not run again within the day', async () => {
    const { models, fetchMock } = await setup({ config: { pricing: { refresh: true } }, cachedAt: Date.now() - 3600_000 })
    await models.loadPricing()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a failed download falls back to the bundled list', async () => {
    const { models, fetchMock } = await setup({ config: { pricing: { refresh: true } } })
    fetchMock.mockRejectedValue(new Error('offline'))
    await models.loadPricing()
    expect((await models.getPricingInfo()).source).toBe('bundled')
    expect(models.getModelCosts('claude-sonnet-4-5')).not.toBeNull()
  })

  it('the env var wins over the setting, both ways', async () => {
    process.env['SESSIONTRACE_PRICING_REFRESH'] = '0'
    const off = await setup({ config: { pricing: { refresh: true } } })
    await off.models.loadPricing()
    expect(off.fetchMock).not.toHaveBeenCalled()
    expect((await off.models.getPricingInfo()).refresh).toEqual({ enabled: false, setBy: 'env' })
    process.env['SESSIONTRACE_PRICING_REFRESH'] = '1'
    const on = await setup()
    await on.models.loadPricing()
    expect(on.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('the Settings toggle writes pricing.refresh and keeps the rest of config.json', async () => {
    const { models, home } = await setup({ config: { currency: { code: 'EUR' } } })
    await models.setPricingRefresh(true)
    const config = JSON.parse(readFileSync(join(home, '.config', 'sessiontrace', 'config.json'), 'utf8'))
    expect(config).toMatchObject({ currency: { code: 'EUR' }, pricing: { refresh: true } })
    expect((await models.getPricingInfo()).refresh.enabled).toBe(true)
  })

  it('refreshPricingNow downloads once whatever the setting', async () => {
    const { models, fetchMock } = await setup()
    const info = await models.refreshPricingNow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(info.source).toBe('downloaded')
    expect(info.refresh.enabled).toBe(false)
  })
})
