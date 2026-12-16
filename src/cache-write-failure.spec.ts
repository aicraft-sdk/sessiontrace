import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from './__fixtures__/worklog/fixture-deps.js'

// A failing cache WRITE (read-only dir, a file where the dir should be) must not throw away what was just fetched:
// the fetched prices and exchange rate are used for this run; only the caching is lost, and it is said once per
// process. Real fs, real code path: the failure is a real EACCES / ENOTDIR. Modules are re-imported per test
// (vi.resetModules) because the warn-once flags and the in-memory prices are module state.
const ENV_KEYS = ['SESSIONTRACE_PRICING_REFRESH', 'HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
const readOnlyDirs: string[] = []
const mk = (prefix = 'tt-cwf-'): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  // These specs cover the downloaded price list (opt-in since the list is bundled): turn the download on.
  process.env['SESSIONTRACE_PRICING_REFRESH'] = '1'
  process.env['HOME'] = mk('tt-cwf-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mk('tt-cwf-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mk('tt-cwf-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mk('tt-cwf-claude-')
  isolateDataPathEnv(mk)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('fs/promises')
  vi.resetModules()
  for (const d of readOnlyDirs.splice(0)) chmodSync(d, 0o700)
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function stubNetwork(code: string, rate: number): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    if (String(url).includes('frankfurter')) return new Response(JSON.stringify({ rates: { [code]: rate } }))
    return new Response(JSON.stringify({ 'fetched-model': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } }))
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function freshModules(): Promise<{ models: typeof import('./models.js'); currency: typeof import('./currency.js') }> {
  vi.resetModules()
  return { models: await import('./models.js'), currency: await import('./currency.js') }
}

/** A cache dir whose writes fail: a regular file stands where the directory should be (mkdir -> ENOTDIR). */
function dirUnderAFile(): string {
  const file = join(mk(), 'not-a-dir')
  writeFileSync(file, 'x')
  return join(file, 'cache')
}

/** An existing cache dir that cannot be written (writeFile -> EACCES). chmod is not enforced for root. */
function readOnlyDir(): string {
  const d = mk()
  mkdirSync(d, { recursive: true })
  chmodSync(d, 0o500)
  readOnlyDirs.push(d)
  return d
}

const isRoot = process.getuid?.() === 0
const stderrLines = (spy: { mock: { calls: unknown[][] } }): string[] => spy.mock.calls.map((c) => String(c[0]))

describe('a failing cache write keeps what was fetched', () => {
  const cases: [string, () => string, boolean][] = [
    ['a file where the cache dir should be (ENOTDIR)', dirUnderAFile, false],
    ['a read-only cache dir (EACCES)', readOnlyDir, isRoot],
  ]

  for (const [name, makeDir, skip] of cases) {
    it.skipIf(skip)(`a failing cache write keeps fetched pricing and rate: ${name}`, async () => {
      const dir = makeDir()
      process.env['TOKENTRACKER_CACHE_DIR'] = dir
      stubNetwork('EUR', 0.9)
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const { models, currency } = await freshModules()

      await models.loadPricing()
      await currency.switchCurrency('EUR')

      expect(models.getModelCosts('fetched-model')).toEqual(expect.objectContaining({ inputCostPerToken: 1e-6, outputCostPerToken: 2e-6 }))
      expect(currency.getCurrency().rate).toBe(0.9)
      const lines = stderrLines(stderr)
      expect(lines.filter((l) => l.includes('pricing cache'))).toHaveLength(1)
      expect(lines.filter((l) => l.includes('exchange rate cache'))).toHaveLength(1)
      expect(lines.join('')).not.toContain(dir)
    })
  }

  it('a working cache dir still gets both files and no warning', async () => {
    const dir = mk()
    process.env['TOKENTRACKER_CACHE_DIR'] = dir
    stubNetwork('CHF', 0.7)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { models, currency } = await freshModules()
    await models.loadPricing()
    await currency.switchCurrency('CHF')
    expect(readdirSync(dir).sort()).toEqual(['exchange-rate.json', 'litellm-pricing.json'])
    expect(currency.getCurrency().rate).toBe(0.7)
    expect(stderr.mock.calls).toEqual([])
  })

  it('5 loadPricing() calls with an unwritable cache dir fetch once and warn once (serve calls it per request)', async () => {
    process.env['TOKENTRACKER_CACHE_DIR'] = dirUnderAFile()
    const fetchMock = stubNetwork('EUR', 0.9)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { models } = await freshModules()
    for (let i = 0; i < 5; i++) await models.loadPricing()
    expect(fetchMock.mock.calls).toHaveLength(1)
    expect(stderrLines(stderr).filter((l) => l.includes('pricing cache'))).toHaveLength(1)
    expect(models.getModelCosts('fetched-model')).not.toBeNull()
  })

  it('the in-memory prices expire with the cache TTL, and the next refetch does not warn again (once per process)', async () => {
    process.env['TOKENTRACKER_CACHE_DIR'] = dirUnderAFile()
    const fetchMock = stubNetwork('EUR', 0.9)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { models } = await freshModules()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-10-01T00:00:00Z'))
      await models.loadPricing()
      vi.setSystemTime(new Date('2026-10-02T01:00:00Z'))
      await models.loadPricing()
    } finally {
      vi.useRealTimers()
    }
    expect(fetchMock.mock.calls).toHaveLength(2)
    expect(stderrLines(stderr).filter((l) => l.includes('pricing cache'))).toHaveLength(1)
  })

  it('5 switchCurrency() calls with an unwritable cache dir warn once for the exchange rate', async () => {
    process.env['TOKENTRACKER_CACHE_DIR'] = dirUnderAFile()
    stubNetwork('EUR', 0.9)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { currency } = await freshModules()
    for (let i = 0; i < 5; i++) await currency.switchCurrency('EUR')
    expect(currency.getCurrency().rate).toBe(0.9)
    expect(stderrLines(stderr).filter((l) => l.includes('exchange rate cache'))).toHaveLength(1)
  })

  it('an error that is not an fs error, thrown by the write step, still returns the fetched value with one stderr line', async () => {
    process.env['TOKENTRACKER_CACHE_DIR'] = mk()
    stubNetwork('EUR', 0.9)
    vi.doMock('fs/promises', async (importOriginal) => ({
      ...(await importOriginal<typeof import('fs/promises')>()),
      writeFile: async () => {
        throw new TypeError('not an fs error')
      },
    }))
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { models, currency } = await freshModules()

    await models.loadPricing()
    await currency.switchCurrency('EUR')

    expect(models.getModelCosts('fetched-model')).toEqual(expect.objectContaining({ inputCostPerToken: 1e-6 }))
    expect(currency.getCurrency().rate).toBe(0.9)
    const lines = stderrLines(stderr)
    expect(lines.filter((l) => l.includes('pricing cache') && l.includes('TypeError'))).toHaveLength(1)
    expect(lines.filter((l) => l.includes('exchange rate cache') && l.includes('TypeError'))).toHaveLength(1)
  })
})
