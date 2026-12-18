/**
 * Notification dispatch for burn-rate alerts.
 *
 * Three channels:
 *   desktop  — macOS: osascript, Linux: notify-send. Best-effort (never throws).
 *   webhook  — POST JSON to webhookUrl. Best-effort (never throws).
 *   log      — synchronous write to process.stderr. Always succeeds.
 *
 * All functions are best-effort. Notification failures are caught and warned
 * to stderr but never propagate — a failed notification must never crash the
 * hook-handler.
 */

import type { AlertRule } from './rules.js'
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------
// sendDesktopNotification
// ---------------------------------------------------------------------------

/**
 * Send a desktop notification.
 * macOS: osascript; Linux: notify-send.
 * Best-effort — catches and warns, never throws.
 */
export async function sendDesktopNotification(
  title: string,
  message: string,
): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      // Escape both backslash and double-quote so they cannot break the
      // AppleScript string boundary or inject shell commands (C1).
      // Order matters: escape \ first, then ".
      const escapedTitle = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const escapedMsg = message.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      await execFileAsync('osascript', [
        '-e',
        `display notification "${escapedMsg}" with title "${escapedTitle}"`,
      ])
    } else if (process.platform === 'linux') {
      await execFileAsync('notify-send', [title, message])
    }
    // On Windows or other platforms: no-op
  } catch (err) {
    process.stderr.write(
      `[sessiontrace] desktop notification failed: ${(err as Error).message}\n`,
    )
  }
}

// ---------------------------------------------------------------------------
// sendWebhookNotification
// ---------------------------------------------------------------------------

/**
 * POST a JSON payload to the webhook URL.
 * Best-effort — catches and warns, never throws.
 */
export async function sendWebhookNotification(
  url: string,
  payload: object,
): Promise<void> {
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch (err) {
    process.stderr.write(
      `[sessiontrace] webhook notification failed (${url}): ${(err as Error).message}\n`,
    )
  }
}

// ---------------------------------------------------------------------------
// sendLogNotification
// ---------------------------------------------------------------------------

/**
 * Write an alert message to stderr (always visible regardless of
 * TOKENTRACKER_VERBOSE). Used by the 'log' notify channel.
 */
export function sendLogNotification(rule: AlertRule, value: number, sessionId?: string): void {
  process.stderr.write(`[ALERT] ${rule.name}: ${describeAlert(rule, value, sessionId)}\n`)
}

/** One line saying what crossed which threshold, in the metric's own unit. */
export function describeAlert(rule: AlertRule, value: number, sessionId?: string): string {
  const { metric, threshold } = rule.condition
  const where = sessionId ? ` in session ${sessionId.slice(-8)}` : ''
  if (metric === 'retry_loop') return `${value} tool calls stuck in retry loops${where} (limit ${threshold})`
  return `${metric} = $${value.toFixed(4)}${where} exceeds threshold $${threshold}`
}

// ---------------------------------------------------------------------------
// dispatchAlert
// ---------------------------------------------------------------------------

/**
 * Route to the correct notification channel based on rule.notify.
 * Best-effort: never throws.
 */
export async function dispatchAlert(rule: AlertRule, value: number, sessionId?: string): Promise<void> {
  const title = `sessiontrace alert: ${rule.name}`
  const message = describeAlert(rule, value, sessionId)

  if (rule.notify === 'desktop') {
    await sendDesktopNotification(title, message)
  } else if (rule.notify === 'webhook') {
    if (rule.webhookUrl) {
      await sendWebhookNotification(rule.webhookUrl, {
        alert: rule.name,
        metric: rule.condition.metric,
        value,
        threshold: rule.condition.threshold,
        ...(sessionId ? { sessionId } : {}),
        firedAt: new Date().toISOString(),
      })
    } else {
      // H2: warn when webhook is configured but no URL is provided
      process.stderr.write(
        `[sessiontrace] alert "${rule.name}" has notify=webhook but no webhookUrl configured\n`,
      )
    }
  } else {
    // 'log' channel
    sendLogNotification(rule, value, sessionId)
  }
}
