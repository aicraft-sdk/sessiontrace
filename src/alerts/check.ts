/**
 * Alert evaluation engine.
 *
 * evaluateAlerts() is the main entry point called fire-and-forget from
 * hook-handler. It must:
 *   - Complete in <50ms on normal runs (SQLite queries are sync, fast)
 *   - Never throw — all errors are caught and warned to stderr
 *   - Never crash the hook-handler
 *
 * Cooldown state is persisted at $TOKENTRACKER_CONFIG_DIR/alert-cooldowns.json:
 *   { [alertId]: { lastFiredAt: string (ISO) } }
 */

import { join } from 'path'
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs'
import { configDir } from '../paths.js'
import { loadAlerts, type AlertRule, type AlertMetric } from './rules.js'
import { dispatchAlert } from './notify.js'
import { recordFired, type FiredAlert } from './history.js'
import { computeSessionMetrics, defaultSessionMetricDeps, SESSION_METRICS, type SessionMetricDeps } from './session-metrics.js'
import { queryEvents } from '../timeline/index/query.js'
import { calculateCost } from '../models.js'
import { FALLBACK_PRICING } from '../models.js'

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function getCooldownPath(): string {
  return join(configDir(), 'alert-cooldowns.json')
}

// ---------------------------------------------------------------------------
// Cooldown state
// ---------------------------------------------------------------------------

type CooldownEntry = { lastFiredAt: string }
type CooldownMap = Record<string, CooldownEntry>

function loadCooldowns(): CooldownMap {
  try {
    const raw = readFileSync(getCooldownPath(), 'utf-8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as CooldownMap
    }
    return {}
  } catch {
    return {}
  }
}

function saveCooldowns(cooldowns: CooldownMap): void {
  try {
    mkdirSync(configDir(), { recursive: true })
    // H5: atomic write via tmp + rename — same pattern as saveAlerts()
    const tmpPath = getCooldownPath() + '.tmp'
    writeFileSync(tmpPath, JSON.stringify(cooldowns, null, 2) + '\n', 'utf-8')
    renameSync(tmpPath, getCooldownPath())
  } catch {
    // best-effort — silently skip if we can't write cooldowns
  }
}

// ---------------------------------------------------------------------------
// Per-session evaluation throttle
// ---------------------------------------------------------------------------

/** Reading a session's transcript on every tool call would slow the agent down: once per session per 30 s is plenty. */
export const SESSION_EVAL_MIN_MS = 30_000
const EVAL_STATE_KEEP = 50

function getEvalStatePath(): string {
  return join(configDir(), 'alert-eval.json')
}

function loadEvalState(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(getEvalStatePath(), 'utf-8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, number>) : {}
  } catch {
    return {}
  }
}

function saveEvalState(state: Record<string, number>, sessionId: string, now: number): void {
  try {
    mkdirSync(configDir(), { recursive: true })
    const next = { ...state, [sessionId]: now }
    const keep = Object.entries(next).sort(([, a], [, b]) => b - a).slice(0, EVAL_STATE_KEEP)
    const tmp = getEvalStatePath() + '.tmp'
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(keep)) + '\n', 'utf-8')
    renameSync(tmp, getEvalStatePath())
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Metric computation
// ---------------------------------------------------------------------------

/**
 * Compute spend using a heuristic: sum token costs using FALLBACK_PRICING
 * for claude-sonnet-4-6 as the reference model.
 *
 * This is a fast approximation — the exact per-event model may differ.
 * Sufficient for alerting purposes (same heuristic as cache-report).
 */
function computeSpendFromEvents(events: ReturnType<typeof queryEvents>): number {
  const pricing = FALLBACK_PRICING['claude-sonnet-4-6']
  if (!pricing) return 0

  let totalUSD = 0
  for (const event of events) {
    if (!event.tokens) continue
    const input = event.tokens.input ?? 0
    const output = event.tokens.output ?? 0
    const cacheWrite = event.tokens.cacheWrite ?? 0
    const cacheRead = event.tokens.cacheRead ?? 0
    if (input === 0 && output === 0 && cacheWrite === 0 && cacheRead === 0) continue

    // calculateCost uses pricing from model name; fall back to FALLBACK_PRICING calc
    const cost = calculateCost('claude-sonnet-4-6', input, output, cacheWrite, cacheRead, 0)
    totalUSD += cost
  }
  return totalUSD
}

// ---------------------------------------------------------------------------
// evaluateAlerts
// ---------------------------------------------------------------------------

/**
 * Evaluate all alert rules against current metrics.
 * Called fire-and-forget from hook-handler — never throws, never blocks.
 */
export type EvaluateContext = {
  /** The session the hook event belongs to; per-session metrics (session_cost, retry_loop) are about it. */
  sessionId?: string
}

export type EvaluateDeps = { sessionMetrics?: SessionMetricDeps; now?: () => number }

export async function evaluateAlerts(ctx: EvaluateContext = {}, deps: EvaluateDeps = {}): Promise<void> {
  try {
    const rules = loadAlerts()
    if (rules.length === 0) return

    const now = (deps.now ?? Date.now)()
    const sessionId = ctx.sessionId || undefined
    const cooldowns = loadCooldowns()

    // Pre-compute which metrics we need to avoid redundant queries
    const metricsNeeded = new Set<AlertMetric>(rules.map(r => r.condition.metric))

    // Cache metric values so we only query each once
    const metricValues = new Map<AlertMetric, number>()

    if (metricsNeeded.has('spend_24h')) {
      try {
        const since24h = new Date(now - 24 * 60 * 60 * 1000).toISOString()
        const events = queryEvents({ since: since24h })
        metricValues.set('spend_24h', computeSpendFromEvents(events))
      } catch {
        metricValues.set('spend_24h', 0)
      }
    }

    if (metricsNeeded.has('spend_hourly')) {
      try {
        const since1h = new Date(now - 60 * 60 * 1000).toISOString()
        const events = queryEvents({ since: since1h })
        metricValues.set('spend_hourly', computeSpendFromEvents(events))
      } catch {
        metricValues.set('spend_hourly', 0)
      }
    }

    // Per-session metrics are read from the session itself, at most once per session per SESSION_EVAL_MIN_MS.
    // Without a session (an old caller), session_cost falls back to the 24 h spend.
    const scoped = new Set<AlertMetric>()
    if (sessionId && [...metricsNeeded].some((m) => SESSION_METRICS.includes(m))) {
      const evalState = loadEvalState()
      if (now - (evalState[sessionId] ?? 0) >= SESSION_EVAL_MIN_MS) {
        saveEvalState(evalState, sessionId, now)
        try {
          const wanted = new Set([...metricsNeeded].filter((m) => SESSION_METRICS.includes(m)))
          for (const [m, v] of await computeSessionMetrics(sessionId, wanted, deps.sessionMetrics ?? defaultSessionMetricDeps)) {
            metricValues.set(m, v)
            scoped.add(m)
          }
        } catch (err) {
          process.stderr.write(`[sessiontrace] session alert metrics failed: ${(err as Error).message}\n`)
        }
      }
    } else if (metricsNeeded.has('session_cost')) {
      process.stderr.write(
        '[sessiontrace] session_cost metric uses 24h spend as proxy (session context not available in hook payload)\n',
      )
      const v24h = metricValues.get('spend_24h')
      if (v24h !== undefined) {
        metricValues.set('session_cost', v24h)
      } else {
        try {
          const since24h = new Date(now - 24 * 60 * 60 * 1000).toISOString()
          const events = queryEvents({ since: since24h })
          metricValues.set('session_cost', computeSpendFromEvents(events))
        } catch {
          metricValues.set('session_cost', 0)
        }
      }
    }

    // Evaluate each rule
    const fired: Array<{ key: string; entry: FiredAlert }> = []

    for (const rule of rules) {
      const metric = rule.condition.metric
      // A per-session metric that was not read this time (throttled) has nothing to say.
      if (sessionId && SESSION_METRICS.includes(metric) && !scoped.has(metric)) continue
      const value = metricValues.get(metric) ?? 0
      const perSession = scoped.has(metric)
      const key = perSession ? `${rule.id}:${sessionId}` : rule.id

      // Strictly greater than — does NOT fire when value === threshold
      if (!(value > rule.condition.threshold)) continue

      // Check cooldown
      const cooldownEntry = cooldowns[key]
      if (cooldownEntry) {
        const lastFired = new Date(cooldownEntry.lastFiredAt).getTime()
        const cooldownMs = rule.cooldownMins * 60 * 1000
        if (now - lastFired < cooldownMs) continue
      }

      // Dispatch alert (fire-and-forget internally; we await to allow tests to verify)
      try {
        await (perSession && sessionId ? dispatchAlert(rule, value, sessionId) : dispatchAlert(rule, value))
      } catch {
        // best-effort — notification failures must never crash evaluation
      }

      fired.push({
        key,
        entry: { ts: new Date(now).toISOString(), ruleId: rule.id, name: rule.name, metric, value, threshold: rule.condition.threshold, ...(perSession ? { sessionId } : {}) },
      })
    }

    // Update cooldowns for all fired rules and keep the history
    if (fired.length > 0) {
      const updatedCooldowns = { ...cooldowns }
      const nowIso = new Date(now).toISOString()
      for (const f of fired) updatedCooldowns[f.key] = { lastFiredAt: nowIso }
      saveCooldowns(updatedCooldowns)
      recordFired(fired.map((f) => f.entry))
    }
  } catch (err) {
    // M5: top-level catch writes to stderr so operators can see degradation.
    // Evaluation must NEVER throw — a failed evaluation must never crash hook-handler.
    // hook-handler calls this on every tool call: a persistent failure (an invalid config dir override) is said once per process.
    const message = (err as Error)?.message ?? String(err)
    if (!reportedFailures.has(message)) {
      reportedFailures.add(message)
      process.stderr.write(`[sessiontrace] evaluateAlerts failed: ${message}\n`)
    }
  }
}

/** Failure messages already written to stderr by this process (one line each). */
const reportedFailures = new Set<string>()
