/**
 * Fired-alert history: the last alerts that fired, kept at <config dir>/alert-history.json so the CLI and the dashboard
 * can show what happened. Local file only; best-effort (a write failure never breaks alerting).
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs'
import { join } from 'path'
import { configDir } from '../paths.js'
import type { AlertMetric } from './rules.js'

export const HISTORY_LIMIT = 100

export type FiredAlert = {
  ts: string
  ruleId: string
  name: string
  metric: AlertMetric
  value: number
  threshold: number
  /** The session the alert is about (per-session metrics), when there is one. */
  sessionId?: string
}

function historyPath(): string {
  return join(configDir(), 'alert-history.json')
}

/** Newest first. Missing or unreadable history is an empty list. */
export function loadHistory(): FiredAlert[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(historyPath(), 'utf-8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((e): e is FiredAlert => !!e && typeof e === 'object' && typeof (e as FiredAlert).ts === 'string' && typeof (e as FiredAlert).ruleId === 'string')
  } catch {
    return []
  }
}

export function recordFired(entries: FiredAlert[]): void {
  if (entries.length === 0) return
  try {
    mkdirSync(configDir(), { recursive: true })
    const next = [...entries.slice().reverse(), ...loadHistory()].slice(0, HISTORY_LIMIT)
    const tmp = historyPath() + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf-8')
    renameSync(tmp, historyPath())
  } catch {
    // best-effort
  }
}
