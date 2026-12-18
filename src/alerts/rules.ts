/**
 * Alert rule store for burn-rate alerts.
 *
 * Rules are persisted at $TOKENTRACKER_CONFIG_DIR/alerts.json
 * (defaults to ~/.config/sessiontrace/alerts.json).
 *
 * Atomic write (tmp + rename) — same pattern as src/metadata/store.ts.
 * Returns [] on ENOENT (first run).
 * Throws on schema corruption (caller surfacing is mandatory).
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs'
import { join } from 'path'
import { HomeUnavailableError, configDir } from '../paths.js'

// ---------------------------------------------------------------------------
// validateRule — type-guard for AlertRule (H3)
// ---------------------------------------------------------------------------

/**
 * Type-guard that verifies an unknown value has all required AlertRule fields
 * with the correct types. Used by loadAlerts() to skip malformed entries.
 */
export function validateRule(r: unknown): r is AlertRule {
  if (typeof r !== 'object' || r === null) return false
  const obj = r as Record<string, unknown>
  if (typeof obj['id'] !== 'string') return false
  if (typeof obj['name'] !== 'string') return false
  if (typeof obj['cooldownMins'] !== 'number') return false
  if (typeof obj['notify'] !== 'string') return false
  const cond = obj['condition']
  if (!cond || typeof cond !== 'object') return false
  const condObj = cond as Record<string, unknown>
  if (typeof condObj['metric'] !== 'string') return false
  if (typeof condObj['threshold'] !== 'number') return false
  return true
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type AlertMetric = 'spend_24h' | 'spend_hourly' | 'session_cost' | 'retry_loop'

export type AlertCondition = {
  metric: AlertMetric
  op: '>'
  threshold: number
}

export type AlertNotify = 'desktop' | 'log' | 'webhook'

export type AlertRule = {
  id: string
  name: string
  condition: AlertCondition
  notify: AlertNotify
  webhookUrl?: string
  cooldownMins: number
}

// ---------------------------------------------------------------------------
// Config path helpers
// ---------------------------------------------------------------------------

export function getAlertsPath(): string {
  return join(configDir(), 'alerts.json')
}

// ---------------------------------------------------------------------------
// loadAlerts
// ---------------------------------------------------------------------------

/**
 * Load alert rules from disk.
 *
 * Returns [] on ENOENT (normal first run).
 * Throws on corrupt JSON or unexpected top-level schema.
 */
export function loadAlerts(): AlertRule[] {
  let path: string
  try {
    path = getAlertsPath()
  } catch (err) {
    // No usable home directory: there is no rules file (the CLI refuses an empty HOME before it gets here).
    if (err instanceof HomeUnavailableError) return []
    throw err
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf-8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw err
  }

  // Throws on parse failure — callers must handle corrupt-file case.
  const parsed: unknown = JSON.parse(raw)

  if (!Array.isArray(parsed)) {
    throw new Error(
      `alerts.json: expected a top-level array but got ${typeof parsed}. ` +
      `Fix or delete the file at: ${path}`
    )
  }

  // Per-entry validation: skip malformed entries and warn (H3)
  const valid: AlertRule[] = []
  for (const entry of parsed) {
    if (validateRule(entry)) {
      valid.push(entry)
    } else {
      process.stderr.write(
        `[sessiontrace] skipping malformed alert rule (missing required fields): ${JSON.stringify(entry)}\n`,
      )
    }
  }
  return valid
}

// ---------------------------------------------------------------------------
// saveAlerts
// ---------------------------------------------------------------------------

/**
 * Atomically persist the full rule list to disk.
 * Write to .tmp then rename — never leaves a partially-written file.
 */
export function saveAlerts(rules: AlertRule[]): void {
  mkdirSync(configDir(), { recursive: true })

  const path = getAlertsPath()
  const tmpPath = `${path}.tmp`

  writeFileSync(tmpPath, JSON.stringify(rules, null, 2) + '\n', 'utf-8')
  renameSync(tmpPath, path)
}

// ---------------------------------------------------------------------------
// addAlert
// ---------------------------------------------------------------------------

/**
 * Add a new alert rule. Generates a short 8-char UUID, persists, returns
 * the full AlertRule.
 */
export function addAlert(rule: Omit<AlertRule, 'id'>): AlertRule {
  const existing = loadAlerts()
  const newRule: AlertRule = {
    id: crypto.randomUUID().slice(0, 8),
    ...rule,
  }
  existing.push(newRule)
  saveAlerts(existing)
  return newRule
}

// ---------------------------------------------------------------------------
// removeAlert
// ---------------------------------------------------------------------------

/**
 * Remove alert rule by ID.
 * Returns true if the rule was found and removed, false otherwise.
 */
export function removeAlert(id: string): boolean {
  const existing = loadAlerts()
  const filtered = existing.filter(r => r.id !== id)
  if (filtered.length === existing.length) return false
  saveAlerts(filtered)
  return true
}

// ---------------------------------------------------------------------------
// getAlert
// ---------------------------------------------------------------------------

/**
 * Get a single alert rule by ID.
 * Returns undefined if not found.
 */
export function getAlert(id: string): AlertRule | undefined {
  return loadAlerts().find(r => r.id === id)
}
