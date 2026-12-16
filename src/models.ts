import { readFile, writeFile, mkdir } from 'fs/promises'
import { dirname, join } from 'path'

import { describeWriteError } from './cache-write-error.js'
import { readConfig, saveConfig } from './config.js'
import { readEnv } from './env-names.js'
import { cacheDirOrNull } from './paths.js'
import { PRICING_SNAPSHOT_JSON } from './pricing-snapshot.js'

export type ModelCosts = {
  inputCostPerToken: number
  outputCostPerToken: number
  cacheWriteCostPerToken: number
  cacheReadCostPerToken: number
  webSearchCostPerRequest: number
  fastMultiplier: number
}

type LiteLLMEntry = {
  input_cost_per_token?: number
  output_cost_per_token?: number
  cache_creation_input_token_cost?: number
  cache_read_input_token_cost?: number
  provider_specific_entry?: { fast?: number }
}

const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const WEB_SEARCH_COST = 0.01

export const FALLBACK_PRICING: Record<string, ModelCosts> = {
  'claude-opus-4-7': { inputCostPerToken: 5e-6, outputCostPerToken: 25e-6, cacheWriteCostPerToken: 6.25e-6, cacheReadCostPerToken: 0.5e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 6 },
  'claude-opus-4-6': { inputCostPerToken: 5e-6, outputCostPerToken: 25e-6, cacheWriteCostPerToken: 6.25e-6, cacheReadCostPerToken: 0.5e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 6 },
  'claude-opus-4-5': { inputCostPerToken: 5e-6, outputCostPerToken: 25e-6, cacheWriteCostPerToken: 6.25e-6, cacheReadCostPerToken: 0.5e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-opus-4-1': { inputCostPerToken: 15e-6, outputCostPerToken: 75e-6, cacheWriteCostPerToken: 18.75e-6, cacheReadCostPerToken: 1.5e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-opus-4': { inputCostPerToken: 15e-6, outputCostPerToken: 75e-6, cacheWriteCostPerToken: 18.75e-6, cacheReadCostPerToken: 1.5e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-sonnet-4-6': { inputCostPerToken: 3e-6, outputCostPerToken: 15e-6, cacheWriteCostPerToken: 3.75e-6, cacheReadCostPerToken: 0.3e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-sonnet-4-5': { inputCostPerToken: 3e-6, outputCostPerToken: 15e-6, cacheWriteCostPerToken: 3.75e-6, cacheReadCostPerToken: 0.3e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-sonnet-4': { inputCostPerToken: 3e-6, outputCostPerToken: 15e-6, cacheWriteCostPerToken: 3.75e-6, cacheReadCostPerToken: 0.3e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-3-7-sonnet': { inputCostPerToken: 3e-6, outputCostPerToken: 15e-6, cacheWriteCostPerToken: 3.75e-6, cacheReadCostPerToken: 0.3e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-3-5-sonnet': { inputCostPerToken: 3e-6, outputCostPerToken: 15e-6, cacheWriteCostPerToken: 3.75e-6, cacheReadCostPerToken: 0.3e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-haiku-4-5': { inputCostPerToken: 1e-6, outputCostPerToken: 5e-6, cacheWriteCostPerToken: 1.25e-6, cacheReadCostPerToken: 0.1e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'claude-3-5-haiku': { inputCostPerToken: 0.8e-6, outputCostPerToken: 4e-6, cacheWriteCostPerToken: 1e-6, cacheReadCostPerToken: 0.08e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-4o': { inputCostPerToken: 2.5e-6, outputCostPerToken: 10e-6, cacheWriteCostPerToken: 2.5e-6, cacheReadCostPerToken: 1.25e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-4o-mini': { inputCostPerToken: 0.15e-6, outputCostPerToken: 0.6e-6, cacheWriteCostPerToken: 0.15e-6, cacheReadCostPerToken: 0.075e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gemini-2.5-pro': { inputCostPerToken: 1.25e-6, outputCostPerToken: 10e-6, cacheWriteCostPerToken: 1.25e-6, cacheReadCostPerToken: 0.315e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-5.3-codex': { inputCostPerToken: 2.5e-6, outputCostPerToken: 10e-6, cacheWriteCostPerToken: 2.5e-6, cacheReadCostPerToken: 1.25e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-5.4': { inputCostPerToken: 2.5e-6, outputCostPerToken: 10e-6, cacheWriteCostPerToken: 2.5e-6, cacheReadCostPerToken: 1.25e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-5.4-mini': { inputCostPerToken: 0.4e-6, outputCostPerToken: 1.6e-6, cacheWriteCostPerToken: 0.4e-6, cacheReadCostPerToken: 0.2e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-5': { inputCostPerToken: 2.5e-6, outputCostPerToken: 10e-6, cacheWriteCostPerToken: 2.5e-6, cacheReadCostPerToken: 1.25e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-5-mini': { inputCostPerToken: 0.4e-6, outputCostPerToken: 1.6e-6, cacheWriteCostPerToken: 0.4e-6, cacheReadCostPerToken: 0.2e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-4.1': { inputCostPerToken: 2e-6, outputCostPerToken: 8e-6, cacheWriteCostPerToken: 2e-6, cacheReadCostPerToken: 0.5e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-4.1-mini': { inputCostPerToken: 0.4e-6, outputCostPerToken: 1.6e-6, cacheWriteCostPerToken: 0.4e-6, cacheReadCostPerToken: 0.1e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'gpt-4.1-nano': { inputCostPerToken: 0.1e-6, outputCostPerToken: 0.4e-6, cacheWriteCostPerToken: 0.1e-6, cacheReadCostPerToken: 0.025e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'o3': { inputCostPerToken: 10e-6, outputCostPerToken: 40e-6, cacheWriteCostPerToken: 10e-6, cacheReadCostPerToken: 2.5e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'o4-mini': { inputCostPerToken: 1.1e-6, outputCostPerToken: 4.4e-6, cacheWriteCostPerToken: 1.1e-6, cacheReadCostPerToken: 0.275e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'MiniMax-M2.7-highspeed': { inputCostPerToken: 0.6e-6, outputCostPerToken: 2.4e-6, cacheWriteCostPerToken: 0.375e-6, cacheReadCostPerToken: 0.06e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
  'MiniMax-M2.7': { inputCostPerToken: 0.3e-6, outputCostPerToken: 1.2e-6, cacheWriteCostPerToken: 0.375e-6, cacheReadCostPerToken: 0.06e-6, webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: 1 },
}

let pricingCache: Map<string, ModelCosts> | null = null

// Where prices come from (David, 2026-12-16: "bundle + optional refresh"). Each release ships LiteLLM's list as of its
// build (src/pricing-snapshot.ts, scripts/pricing-snapshot.mjs), so costs work offline and nothing is downloaded by
// default. Refreshing is opt-in: `pricing.refresh: true` in config.json (the Settings tab) or SESSIONTRACE_PRICING_REFRESH=1
// downloads the list at most once a day; `sessiontrace pricing refresh` downloads it once. A downloaded list is used
// while it is newer than the bundled one, so a release with newer prices wins over an old download.
export type PricingInfo = {
  source: 'bundled' | 'downloaded'
  /** ISO time the list in use was published in the release (bundled) or downloaded. */
  asOf: string
  models: number
  refresh: { enabled: boolean; setBy: 'env' | 'setting' | null }
}

let bundled: { map: Map<string, ModelCosts>; at: number } | null = null
let currentInfo: { source: PricingInfo['source']; at: number; models: number } | null = null

function bundledPricing(): { map: Map<string, ModelCosts>; at: number } {
  if (bundled) return bundled
  const snap = JSON.parse(PRICING_SNAPSHOT_JSON) as { generatedAt: string; models: Record<string, number[]> }
  const map = new Map<string, ModelCosts>()
  for (const [name, r] of Object.entries(snap.models)) {
    map.set(name, {
      inputCostPerToken: r[0]!, outputCostPerToken: r[1]!, cacheWriteCostPerToken: r[2]!, cacheReadCostPerToken: r[3]!,
      webSearchCostPerRequest: WEB_SEARCH_COST, fastMultiplier: r[4] ?? 1,
    })
  }
  bundled = { map, at: Date.parse(snap.generatedAt) || 0 }
  return bundled
}

/** Whether the daily download is on: the env var wins (1/true on, 0/false off), then `pricing.refresh` in config.json. */
async function refreshSetting(): Promise<PricingInfo['refresh']> {
  const v = readEnv('PRICING_REFRESH')?.trim().toLowerCase()
  if (v !== undefined && v !== '') return { enabled: v !== '0' && v !== 'false', setBy: 'env' }
  try {
    const config = await readConfig()
    return { enabled: config.pricing?.refresh === true, setBy: config.pricing?.refresh === undefined ? null : 'setting' }
  } catch {
    return { enabled: false, setBy: null }
  }
}

/** The Settings tab's toggle: `pricing.refresh` in config.json. */
export async function setPricingRefresh(enabled: boolean): Promise<void> {
  const config = await readConfig()
  await saveConfig({ ...config, pricing: { ...config.pricing, refresh: enabled } })
}

function use(map: Map<string, ModelCosts>, source: PricingInfo['source'], at: number): void {
  pricingCache = map
  currentInfo = { source, at, models: map.size }
}

/** Which price list is in use (after loadPricing) and whether the daily download is on. */
export async function getPricingInfo(): Promise<PricingInfo> {
  const refresh = await refreshSetting()
  const info = currentInfo ?? { source: 'bundled' as const, at: bundledPricing().at, models: bundledPricing().map.size }
  return { source: info.source, asOf: new Date(info.at).toISOString(), models: info.models, refresh }
}

/** The pricing cache file, or null when no cache directory resolves (empty HOME and no override): then nothing is read or written. */
function getCachePath(): string | null {
  const dir = cacheDirOrNull()
  return dir === null ? null : join(dir, 'litellm-pricing.json')
}

function parseLiteLLMEntry(entry: LiteLLMEntry): ModelCosts | null {
  if (entry.input_cost_per_token === undefined || entry.output_cost_per_token === undefined) return null
  return {
    inputCostPerToken: entry.input_cost_per_token,
    outputCostPerToken: entry.output_cost_per_token,
    cacheWriteCostPerToken: entry.cache_creation_input_token_cost ?? entry.input_cost_per_token * 1.25,
    cacheReadCostPerToken: entry.cache_read_input_token_cost ?? entry.input_cost_per_token * 0.1,
    webSearchCostPerRequest: WEB_SEARCH_COST,
    fastMultiplier: entry.provider_specific_entry?.fast ?? 1,
  }
}

// Prices fetched while the cache could not be written. serve calls loadPricing() on every request, so they are kept
// in memory (for the cache TTL) instead of being fetched again each time, and the warning is printed once per process.
let unsavedPricing: { map: Map<string, ModelCosts>; at: number } | null = null
let warnedPricingWrite = false

async function fetchAndCachePricing(): Promise<{ pricing: Map<string, ModelCosts>; saved: boolean }> {
  const response = await fetch(LITELLM_URL)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json() as Record<string, LiteLLMEntry>
  const pricing = new Map<string, ModelCosts>()

  for (const [name, entry] of Object.entries(data)) {
    const costs = parseLiteLLMEntry(entry)
    if (!costs) continue
    pricing.set(name, costs)
    // Also index by stripped name so lookups work without provider prefix:
    // 'anthropic/claude-opus-4-6' is also queryable as 'claude-opus-4-6'.
    // First write wins so direct-provider entries take precedence over re-hosters.
    const stripped = name.replace(/^[^/]+\//, '')
    if (stripped !== name && !pricing.has(stripped)) pricing.set(stripped, costs)
  }

  const cachePath = getCachePath()
  if (cachePath === null) return { pricing, saved: true }
  // Exactly the write step: whatever it throws, the fetched prices are still correct, so it never propagates.
  try {
    await mkdir(dirname(cachePath), { recursive: true })
    await writeFile(cachePath, JSON.stringify({
      timestamp: Date.now(),
      data: Object.fromEntries(pricing),
    }))
  } catch (err) {
    if (!warnedPricingWrite) {
      warnedPricingWrite = true
      process.stderr.write(`sessiontrace: could not save the pricing cache (${describeWriteError(err)}); using the fetched prices\n`)
    }
    return { pricing, saved: false }
  }
  return { pricing, saved: true }
}

/** The last downloaded list, whatever its age (the caller decides), or null when there is none. */
async function loadCachedPricing(): Promise<{ map: Map<string, ModelCosts>; at: number } | null> {
  const cachePath = getCachePath()
  if (cachePath === null) return null
  try {
    const raw = await readFile(cachePath, 'utf-8')
    const cached = JSON.parse(raw) as { timestamp: number; data: Record<string, ModelCosts> }
    if (typeof cached.timestamp !== 'number' || !cached.data || typeof cached.data !== 'object') return null
    return { map: new Map(Object.entries(cached.data)), at: cached.timestamp }
  } catch {
    return null
  }
}

export async function loadPricing(): Promise<void> {
  const cached = await loadCachedPricing()
  const { enabled } = await refreshSetting()
  if (enabled) {
    if (cached && Date.now() - cached.at <= CACHE_TTL_MS) return use(cached.map, 'downloaded', cached.at)
    if (unsavedPricing !== null && Date.now() - unsavedPricing.at < CACHE_TTL_MS) return use(unsavedPricing.map, 'downloaded', unsavedPricing.at)
    try {
      const { pricing, saved } = await fetchAndCachePricing()
      const at = Date.now()
      unsavedPricing = saved ? null : { map: pricing, at }
      return use(pricing, 'downloaded', at)
    } catch {
      // Offline or blocked: the bundled list (or an older download, below) still prices everything.
    }
  }
  const base = bundledPricing()
  if (cached && cached.at > base.at) return use(cached.map, 'downloaded', cached.at)
  use(base.map, 'bundled', base.at)
}

/** `sessiontrace pricing refresh` and the Settings tab's Refresh button: one download now, whatever the setting. */
export async function refreshPricingNow(): Promise<PricingInfo> {
  const { pricing, saved } = await fetchAndCachePricing()
  const at = Date.now()
  unsavedPricing = saved ? null : { map: pricing, at }
  use(pricing, 'downloaded', at)
  return getPricingInfo()
}

// Known model name variants that providers emit but LiteLLM/fallback don't index under.
// OMP emits 'anthropic--claude-4.6-opus' (double-dash, dot version, tier-last).
// getCanonicalName strips any 'provider/' prefix first, so only the post-strip
// forms need to be listed here.
const BUILTIN_ALIASES: Record<string, string> = {
  'anthropic--claude-4.6-opus':    'claude-opus-4-6',
  'anthropic--claude-4.6-sonnet':  'claude-sonnet-4-6',
  'anthropic--claude-4.5-opus':    'claude-opus-4-5',
  'anthropic--claude-4.5-sonnet':  'claude-sonnet-4-5',
  'anthropic--claude-4.5-haiku':   'claude-haiku-4-5',
}

let userAliases: Record<string, string> = {}

// Called once during CLI startup after config is loaded.
// User aliases take precedence over built-ins.
export function setModelAliases(aliases: Record<string, string>): void {
  userAliases = aliases
}

// Cursor names Claude models version-first: claude-4.5-sonnet, claude-4.5-sonnet-thinking, claude-4-opus.
// Pricing is indexed tier-first (claude-sonnet-4-5); a suffix after the tier (-thinking, -high) bills the same.
const VERSION_FIRST_CLAUDE = /^claude-(\d+)(?:\.(\d+))?-(opus|sonnet|haiku)(?:-.*)?$/

function resolveAlias(model: string): string {
  if (Object.hasOwn(userAliases, model)) return userAliases[model]!
  if (Object.hasOwn(BUILTIN_ALIASES, model)) return BUILTIN_ALIASES[model]!
  const m = VERSION_FIRST_CLAUDE.exec(model)
  if (m) return `claude-${m[3]}-${m[1]}${m[2] !== undefined ? `-${m[2]}` : ''}`
  return model
}
function getCanonicalName(model: string): string {
  return model
    .replace(/@.*$/, '')       // strip pin: claude-sonnet-4-6@20250929 -> claude-sonnet-4-6
    .replace(/-\d{8}$/, '')   // strip date: claude-sonnet-4-20250514 -> claude-sonnet-4
    .replace(/^[^/]+\//, '') // strip provider prefix: anthropic/foo -> foo
}

export function getModelCosts(model: string): ModelCosts | null {
  const canonical = resolveAlias(getCanonicalName(model))

  if (pricingCache?.has(canonical)) return pricingCache.get(canonical)!

  for (const [key, costs] of Object.entries(FALLBACK_PRICING)) {
    if (canonical === key || canonical.startsWith(key + '-')) return costs
  }

  for (const [key, costs] of pricingCache ?? new Map()) {
    if (canonical.startsWith(key)) return costs
  }

  for (const [key, costs] of Object.entries(FALLBACK_PRICING)) {
    if (canonical.startsWith(key)) return costs
  }

  return null
}

export function calculateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  webSearchRequests: number,
  speed: 'standard' | 'fast' = 'standard',
  // The part of cacheCreationTokens written with the 1-hour lifetime (Claude Code uses it): Anthropic bills it at
  // 2x the input price instead of the 5-minute rate. Clamped to cacheCreationTokens.
  cacheWrite1hTokens = 0,
): number {
  const costs = getModelCosts(model)
  if (!costs) return 0

  const multiplier = speed === 'fast' ? costs.fastMultiplier : 1
  const oneHour = Math.min(Math.max(cacheWrite1hTokens, 0), cacheCreationTokens)

  return multiplier * (
    inputTokens * costs.inputCostPerToken +
    outputTokens * costs.outputCostPerToken +
    (cacheCreationTokens - oneHour) * costs.cacheWriteCostPerToken +
    oneHour * costs.inputCostPerToken * 2 +
    cacheReadTokens * costs.cacheReadCostPerToken +
    webSearchRequests * costs.webSearchCostPerRequest
  )
}

export function getShortModelName(model: string): string {
  const canonical = resolveAlias(getCanonicalName(model))
  const shortNames: Record<string, string> = {
    'claude-opus-4-7': 'Opus 4.7',
    'claude-opus-4-6': 'Opus 4.6',
    'claude-opus-4-5': 'Opus 4.5',
    'claude-opus-4-1': 'Opus 4.1',
    'claude-opus-4': 'Opus 4',
    'claude-sonnet-4-6': 'Sonnet 4.6',
    'claude-sonnet-4-5': 'Sonnet 4.5',
    'claude-sonnet-4': 'Sonnet 4',
    'claude-3-7-sonnet': 'Sonnet 3.7',
    'claude-3-5-sonnet': 'Sonnet 3.5',
    'claude-haiku-4-5': 'Haiku 4.5',
    'claude-3-5-haiku': 'Haiku 3.5',
    'gpt-4o-mini': 'GPT-4o Mini',
    'gpt-4o': 'GPT-4o',
    'gpt-4.1-nano': 'GPT-4.1 Nano',
    'gpt-4.1-mini': 'GPT-4.1 Mini',
    'gpt-4.1': 'GPT-4.1',
    'codex-auto-review': 'Codex Auto Review',
    'gpt-5.4-mini': 'GPT-5.4 Mini',
    'gpt-5.4': 'GPT-5.4',
    'gpt-5.3-codex': 'GPT-5.3 Codex',
    'gpt-5.2-low': 'GPT-5.2 Low',
    'gpt-5.2': 'GPT-5.2',
    'gpt-5-mini': 'GPT-5 Mini',
    'gpt-5': 'GPT-5',
    'gemini-2.5-pro': 'Gemini 2.5 Pro',
    'o4-mini': 'o4-mini',
    'o3': 'o3',
    'MiniMax-M2.7-highspeed': 'MiniMax M2.7 Highspeed',
    'MiniMax-M2.7': 'MiniMax M2.7',
  }
  for (const [key, name] of Object.entries(shortNames)) {
    if (canonical.startsWith(key)) return name
  }
  return claudeFamilyName(canonical) ?? canonical
}

/**
 * Display name for Claude model ids the table above does not list yet, so a new release reads
 * "Sonnet 5.5" instead of `claude-sonnet-5-5`: `claude-<family>-<major>[-<minor>][-<date>]`.
 * A minor is one or two digits (a trailing 8-digit date is not a version).
 */
export function claudeFamilyName(model: string): string | undefined {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-|$)/.exec(model)
  if (!m) return undefined
  const family = (m[1] as string).charAt(0).toUpperCase() + (m[1] as string).slice(1)
  return m[3] !== undefined ? `${family} ${m[2]}.${m[3]}` : `${family} ${m[2]}`
}
