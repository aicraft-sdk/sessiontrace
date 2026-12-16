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
export function sendLogNotification(rule: AlertRule, value: number): void {
  process.stderr.write(
    `[ALERT] ${rule.name}: ${rule.condition.metric} = ${value.toFixed(4)} > ${rule.condition.threshold} (threshold)\n`,
  )
}

// ---------------------------------------------------------------------------
// dispatchAlert
// ---------------------------------------------------------------------------

/**
 * Route to the correct notification channel based on rule.notify.
 * Best-effort: never throws.
 */
export async function dispatchAlert(rule: AlertRule, value: number): Promise<void> {
  const title = `sessiontrace alert: ${rule.name}`
  const message =
    `${rule.condition.metric} = $${value.toFixed(4)} exceeds threshold $${rule.condition.threshold}`

  if (rule.notify === 'desktop') {
    await sendDesktopNotification(title, message)
  } else if (rule.notify === 'webhook') {
    if (rule.webhookUrl) {
      await sendWebhookNotification(rule.webhookUrl, {
        alert: rule.name,
        metric: rule.condition.metric,
        value,
        threshold: rule.condition.threshold,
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
    sendLogNotification(rule, value)
  }
}
