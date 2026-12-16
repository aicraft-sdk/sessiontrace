import { readFile, writeFile, mkdir } from 'fs/promises'
import { dirname, join } from 'path'

import { describeWriteError } from './cache-write-error.js'
import { cacheDirOrNull } from './paths.js'
import { readConfig } from './config.js'

type CurrencyState = {
  code: string
  rate: number
  symbol: string
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const FRANKFURTER_URL = 'https://api.frankfurter.app/latest?from=USD&to='
// Defensive bounds on any fetched FX rate. Outside this band the rate is either a parser bug
// or a tampered Frankfurter response, and we refuse to multiply it into displayed costs.
const MIN_VALID_FX_RATE = 0.0001
const MAX_VALID_FX_RATE = 1_000_000

function isValidRate(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isFinite(value)
    && value >= MIN_VALID_FX_RATE
    && value <= MAX_VALID_FX_RATE
}

let active: CurrencyState = { code: 'USD', rate: 1, symbol: '$' }

const USD: CurrencyState = { code: 'USD', rate: 1, symbol: '$' }

// Intl.NumberFormat throws on invalid ISO 4217 codes, so we use it as a validator
export function isValidCurrencyCode(code: string): boolean {
  try {
    new Intl.NumberFormat('en', { style: 'currency', currency: code })
    return true
  } catch {
    return false
  }
}

function resolveSymbol(code: string): string {
  const parts = new Intl.NumberFormat('en', {
    style: 'currency',
    currency: code,
    currencyDisplay: 'symbol',
  }).formatToParts(0)
  return parts.find(p => p.type === 'currency')?.value ?? code
}

function getFractionDigits(code: string): number {
  return new Intl.NumberFormat('en', {
    style: 'currency',
    currency: code,
  }).resolvedOptions().maximumFractionDigits ?? 2
}

/** The exchange-rate cache file, or null when no cache directory resolves (empty HOME and no override). */
function getRateCachePath(): string | null {
  const dir = cacheDirOrNull()
  return dir === null ? null : join(dir, 'exchange-rate.json')
}

async function fetchRate(code: string): Promise<number> {
  const response = await fetch(`${FRANKFURTER_URL}${code}`)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json() as { rates?: Record<string, unknown> }
  const rate = data.rates?.[code]
  if (!isValidRate(rate)) throw new Error(`Invalid rate returned for ${code}`)
  return rate
}

async function loadCachedRate(code: string): Promise<number | null> {
  const cachePath = getRateCachePath()
  if (cachePath === null) return null
  try {
    const raw = await readFile(cachePath, 'utf-8')
    const cached = JSON.parse(raw) as Partial<{ timestamp: number; code: string; rate: number }>
    // Validate every field -- a tampered cache file could set rate to a string, null, or
    // Infinity and break downstream math silently.
    if (typeof cached.code !== 'string' || cached.code !== code) return null
    if (typeof cached.timestamp !== 'number' || !Number.isFinite(cached.timestamp)) return null
    if (Date.now() - cached.timestamp > CACHE_TTL_MS) return null
    if (!isValidRate(cached.rate)) return null
    return cached.rate
  } catch {
    return null
  }
}

// Printed once per process, like the pricing warning in models.ts.
let warnedRateWrite = false

async function cacheRate(code: string, rate: number): Promise<void> {
  const cachePath = getRateCachePath()
  if (cachePath === null) return
  // Exactly the write step: whatever it throws, the fetched rate is still correct, so it never propagates.
  try {
    await mkdir(dirname(cachePath), { recursive: true })
    await writeFile(cachePath, JSON.stringify({ timestamp: Date.now(), code, rate }))
  } catch (err) {
    if (warnedRateWrite) return
    warnedRateWrite = true
    process.stderr.write(`sessiontrace: could not save the exchange rate cache (${describeWriteError(err)}); using the fetched rate\n`)
  }
}

async function getExchangeRate(code: string): Promise<number> {
  if (code === 'USD') return 1

  const cached = await loadCachedRate(code)
  if (cached) return cached

  try {
    const rate = await fetchRate(code)
    await cacheRate(code, rate)
    return rate
  } catch {
    return 1
  }
}

export async function loadCurrency(): Promise<void> {
  const config = await readConfig()
  if (!config.currency) return

  const code = config.currency.code.toUpperCase()
  const rate = await getExchangeRate(code)
  const symbol = config.currency.symbol ?? resolveSymbol(code)

  active = { code, rate, symbol }
}

export function getCurrency(): CurrencyState {
  return active
}

export async function switchCurrency(code: string): Promise<void> {
  if (code === 'USD') {
    active = USD
    return
  }
  const rate = await getExchangeRate(code)
  const symbol = resolveSymbol(code)
  active = { code, rate, symbol }
}

export function getCostColumnHeader(): string {
  return `Cost (${active.code})`
}

export function convertCost(costUSD: number): number {
  const digits = getFractionDigits(active.code)
  const factor = 10 ** digits
  return Math.round(costUSD * active.rate * factor) / factor
}

export function formatCost(costUSD: number): string {
  const { rate, symbol, code } = active
  const cost = costUSD * rate
  const digits = getFractionDigits(code)

  if (digits === 0) return `${symbol}${Math.round(cost)}`

  if (cost >= 1) return `${symbol}${cost.toFixed(2)}`
  if (cost >= 0.01) return `${symbol}${cost.toFixed(3)}`
  return `${symbol}${cost.toFixed(4)}`
}
