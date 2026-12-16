// Cursor's own rates for Auto and its included models (Composer, Grok). These draw from the plan's weekly pool, and
// usage past the pool is billed at the rates below, per million tokens. sessiontrace can't see the pool, so it prices
// this usage at the overage rate and marks it as an estimate (David's decision, 2026-12-16).
// Auto (Cost mode, the only Auto on individual plans) bills as an included-model request without saying which model
// served it, so it is priced at Composer 2.5's rate.
// Source: Cursor's Models & Pricing page (cursor.com/docs/models, now served at
// docs.grok.com/build/agents-window/models-and-pricing), read 2026-12-16.
// Third-party models (Claude, GPT, Gemini) are billed by Cursor at the provider's list price, so they keep the
// regular price table (models.ts).

export interface CursorRate { input: number; cacheRead: number; output: number }

const M = 1e-6
const COMPOSER: CursorRate = { input: 0.5 * M, cacheRead: 0.2 * M, output: 2.5 * M }
const COMPOSER_FAST: CursorRate = { input: 3 * M, cacheRead: 0.5 * M, output: 15 * M }
const GROK: CursorRate = { input: 2 * M, cacheRead: 0.5 * M, output: 6 * M }
const GROK_FAST: CursorRate = { input: 4 * M, cacheRead: 1 * M, output: 12 * M }

/** Auto: no model recorded, or Cursor's "default" / "auto". */
export function isCursorAutoModel(model: string | null | undefined): boolean {
  const m = (model ?? '').trim().toLowerCase()
  return m === '' || m === 'default' || m === 'auto'
}

/** The overage rate for Auto or an included model, or null for a third-party model (priced at its list price). */
export function cursorIncludedRate(model: string | null | undefined): CursorRate | null {
  if (isCursorAutoModel(model)) return COMPOSER
  const m = (model ?? '').toLowerCase()
  const fast = /\bfast\b|-fast/.test(m)
  if (m.includes('composer')) return fast ? COMPOSER_FAST : COMPOSER
  if (m.includes('grok')) return fast ? GROK_FAST : GROK
  return null
}

/** Cost of one call at its overage rate; null when the model is not Auto or an included model. */
export function cursorIncludedCost(model: string | null | undefined, inputTokens: number, outputTokens: number, cacheReadTokens = 0): number | null {
  const r = cursorIncludedRate(model)
  if (!r) return null
  return inputTokens * r.input + outputTokens * r.output + cacheReadTokens * r.cacheRead
}
