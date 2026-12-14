import type { Command } from 'commander'
import { buildTopSnapshot } from '../live-sessions.js'
import type { LiveSessionRow, LivenessPartial } from '../live-sessions.js'

export function register(program: Command): void {
  program
    .command('top')
    .description('Live monitor: show active AI agent sessions with token usage and burn-rate')
    .option('--once', 'Print snapshot and exit (non-interactive)')
    .option('--json', 'Output JSON snapshot and exit')
    .option('--provider <name>', 'Filter to provider (default: all)', 'all')
    .option('--refresh <seconds>', 'Refresh interval in seconds (0 = adaptive)', '0')
    .option('--ports', 'Show listening ports panel alongside sessions (uses lsof; degrades gracefully)')
    .action(async (opts: { once?: boolean; json?: boolean; provider: string; refresh: string; ports?: boolean }) => {
      const provider = opts.provider ?? 'all'
      const refreshSeconds = parseInt(opts.refresh ?? '0', 10) || 0

      if (opts.json) {
        // JSON snapshot mode — build once and print.
        let partial: LivenessPartial | null = null
        const rows = await buildTopSnapshot(provider, { onPartial: (p) => { partial = p } })
        const snapshot: Record<string, unknown> = {
          sessions: rows.map(rowToJson),
          generatedAt: new Date().toISOString(),
        }
        // Optional: present only when some live-capture files could not be read (status may be stale).
        if (partial) snapshot['livenessPartial'] = partial
        if (opts.ports) {
          const { inspectPorts } = await import('../process-inspect.js')
          const portsResult = await inspectPorts()
          snapshot['ports'] = portsResult
        }
        console.log(JSON.stringify(snapshot, null, 2))
        return
      }

      if (opts.once) {
        // Non-interactive snapshot mode — render once and exit.
        const { renderTop } = await import('../top.js')
        await renderTop({ provider, refreshSeconds, once: true, showPorts: opts.ports ?? false })
        return
      }

      // Live TUI mode.
      const { renderTop } = await import('../top.js')
      await renderTop({ provider, refreshSeconds, once: false, showPorts: opts.ports ?? false })
    })
}

function rowToJson(row: LiveSessionRow) {
  return {
    sessionId: row.sessionId,
    cwd: row.cwd,
    modelName: row.modelName,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    totalCostUsd: row.totalCostUsd,
    burnRateUsdPerHour: row.burnRateUsdPerHour,
    contextPct: row.contextPct,
    status: row.status,
    lastTs: row.lastTs,
  }
}
