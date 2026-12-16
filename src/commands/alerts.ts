/**
 * sessiontrace alerts — manage burn-rate alert rules.
 *
 * Subcommands:
 *   alerts list                                         — print all rules as a table
 *   alerts add --name <n> --metric <m> --gt <t> --notify <type> [--webhook-url <u>] [--cooldown <mins>]
 *   alerts remove <id>                                  — remove by ID; exit 1 if not found
 *   alerts test <id>                                    — fire a test notification (bypasses threshold/cooldown)
 *
 * Follows the register(program: Command): void pattern used by all other commands.
 */

import type { Command } from 'commander'
import { loadAlerts, addAlert, removeAlert, getAlert, type AlertMetric, type AlertNotify } from '../alerts/rules.js'
import { dispatchAlert } from '../alerts/notify.js'

const VALID_METRICS: AlertMetric[] = ['spend_24h', 'spend_hourly', 'session_cost']
const VALID_NOTIFY: AlertNotify[] = ['desktop', 'log', 'webhook']

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function padEnd(s: string, len: number): string {
  return s.length >= len ? s : s + ' '.repeat(len - s.length)
}

// ---------------------------------------------------------------------------
// register
// ---------------------------------------------------------------------------

export function register(program: Command): void {
  const alerts = program
    .command('alerts')
    .description('Manage burn-rate alert rules')

  // -------------------------------------------------------------------------
  // alerts list
  // -------------------------------------------------------------------------
  alerts
    .command('list')
    .description('Print all alert rules as a table')
    .action(() => {
      let rules
      try {
        rules = loadAlerts()
      } catch (err) {
        process.stderr.write(
          `Error: alerts.json is corrupt — fix or delete the file at: ${(err as NodeJS.ErrnoException).message}\n`,
        )
        process.exitCode = 1
        return
      }
      if (rules.length === 0) {
        process.stdout.write('No alert rules configured. Use `sessiontrace alerts add` to create one.\n')
        return
      }
      const header = [
        padEnd('ID', 10),
        padEnd('NAME', 20),
        padEnd('METRIC', 14),
        padEnd('GT', 10),
        padEnd('NOTIFY', 8),
        padEnd('COOLDOWN', 10),
      ].join(' ')
      const divider = '-'.repeat(header.length)
      process.stdout.write(header + '\n' + divider + '\n')
      for (const rule of rules) {
        const row = [
          padEnd(rule.id, 10),
          padEnd(rule.name, 20),
          padEnd(rule.condition.metric, 14),
          padEnd(String(rule.condition.threshold), 10),
          padEnd(rule.notify, 8),
          padEnd(`${rule.cooldownMins}m`, 10),
        ].join(' ')
        process.stdout.write(row + '\n')
      }
    })

  // -------------------------------------------------------------------------
  // alerts add
  // -------------------------------------------------------------------------
  alerts
    .command('add')
    .description('Add a new alert rule')
    .requiredOption('--name <name>', 'Human-readable rule name')
    .requiredOption('--metric <metric>', `Metric to monitor (${VALID_METRICS.join('|')})`)
    .requiredOption('--gt <threshold>', 'Fire when metric value exceeds this (USD)', parseFloat)
    .requiredOption('--notify <type>', `Notification channel (${VALID_NOTIFY.join('|')})`)
    .option('--webhook-url <url>', 'Webhook URL (required when --notify=webhook)')
    .option('--cooldown <mins>', 'Cooldown in minutes between notifications (default: 60)', '60')
    .action((opts: {
      name: string
      metric: string
      gt: number
      notify: string
      webhookUrl?: string
      cooldown: string
    }) => {
      // M3: reject empty/whitespace names
      if (!opts.name.trim()) {
        process.stderr.write('Error: --name cannot be empty\n')
        process.exitCode = 1
        return
      }

      // Validate metric
      if (!VALID_METRICS.includes(opts.metric as AlertMetric)) {
        process.stderr.write(`Error: --metric must be one of: ${VALID_METRICS.join(', ')}\n`)
        process.exitCode = 1
        return
      }

      // Validate notify channel
      if (!VALID_NOTIFY.includes(opts.notify as AlertNotify)) {
        process.stderr.write(`Error: --notify must be one of: ${VALID_NOTIFY.join(', ')}\n`)
        process.exitCode = 1
        return
      }

      // webhook requires webhookUrl
      if (opts.notify === 'webhook') {
        const url = typeof opts.webhookUrl === 'string' ? opts.webhookUrl.trim() : ''
        if (!url) {
          process.stderr.write('Error: --notify=webhook requires --webhook-url <url>\n')
          process.exitCode = 1
          return
        }
      }

      // Validate threshold
      if (Number.isNaN(opts.gt)) {
        process.stderr.write('Error: --gt must be a number (e.g. 5.00)\n')
        process.exitCode = 1
        return
      }

      // M4: reject negative threshold
      if (opts.gt < 0) {
        process.stderr.write('Error: --gt must be >= 0\n')
        process.exitCode = 1
        return
      }

      // Parse cooldown
      const cooldownStr = typeof opts.cooldown === 'string' ? opts.cooldown : '60'
      const cooldownMins = /^\d+$/.test(cooldownStr) ? parseInt(cooldownStr, 10) : NaN
      if (Number.isNaN(cooldownMins) || cooldownMins < 0) {
        process.stderr.write('Error: --cooldown must be a non-negative integer (minutes)\n')
        process.exitCode = 1
        return
      }

      let rule
      try {
        rule = addAlert({
          name: opts.name,
          condition: {
            metric: opts.metric as AlertMetric,
            op: '>',
            threshold: opts.gt,
          },
          notify: opts.notify as AlertNotify,
          ...(typeof opts.webhookUrl === 'string' ? { webhookUrl: opts.webhookUrl } : {}),
          cooldownMins,
        })
      } catch (err) {
        process.stderr.write(
          `Error: alerts.json is corrupt — fix or delete the file at: ${(err as NodeJS.ErrnoException).message}\n`,
        )
        process.exitCode = 1
        return
      }

      process.stdout.write(`Alert rule created: ${rule.id}\n`)
    })

  // -------------------------------------------------------------------------
  // alerts remove
  // -------------------------------------------------------------------------
  alerts
    .command('remove <id>')
    .description('Remove an alert rule by ID')
    .action((id: string) => {
      let removed
      try {
        removed = removeAlert(id)
      } catch (err) {
        process.stderr.write(
          `Error: alerts.json is corrupt — fix or delete the file at: ${(err as NodeJS.ErrnoException).message}\n`,
        )
        process.exitCode = 1
        return
      }
      if (!removed) {
        process.stderr.write(`Error: alert rule "${id}" not found\n`)
        process.exitCode = 1
        return
      }
      process.stdout.write(`Alert rule "${id}" removed.\n`)
    })

  // -------------------------------------------------------------------------
  // alerts test
  // -------------------------------------------------------------------------
  alerts
    .command('test <id>')
    .description('Fire a test notification for the given rule ID (bypasses threshold and cooldown)')
    .action(async (id: string) => {
      let rule
      try {
        rule = getAlert(id)
      } catch (err) {
        process.stderr.write(
          `Error: alerts.json is corrupt — fix or delete the file at: ${(err as NodeJS.ErrnoException).message}\n`,
        )
        process.exitCode = 1
        return
      }
      if (!rule) {
        process.stderr.write(`Error: alert rule "${id}" not found\n`)
        process.exitCode = 1
        return
      }
      process.stdout.write(`Sending test notification for rule "${rule.name}" (${rule.notify})...\n`)
      try {
        await dispatchAlert(rule, rule.condition.threshold + 0.01)
        process.stdout.write('Done.\n')
      } catch (err) {
        process.stderr.write(`Error dispatching test notification: ${(err as Error).message}\n`)
        process.exitCode = 1
      }
    })
}
