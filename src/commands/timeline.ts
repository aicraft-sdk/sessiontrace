/**
 * `sessiontrace timeline` subcommand group — Phase 12.
 * Currently exposes only one sub-sub-command:
 *   sessiontrace timeline diff <sessionA> <sessionB>
 *
 * Prints the browser URL to open for the diff view.
 * The browser-side split-canvas rendering is handled by the HTTP server.
 */
import { type Command } from 'commander'
import { compareSessions, CompareInputError, scannerCompareDeps, type SessionComparison } from '../timeline/compare-sessions.js'
import { defaultScanner } from '../timeline/session-scan.js'

const fmtMin = (ms: number): string => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`)

export function formatComparison(c: SessionComparison): string {
  const rows: Array<[string, string, string]> = [
    ['session', c.a.sessionId, c.b.sessionId],
    ['provider', c.a.provider, c.b.provider],
    ['cost', `$${c.a.costUSD.toFixed(2)}${c.a.costSource === 'hooks' ? ' (est.)' : ''}`, `$${c.b.costUSD.toFixed(2)}${c.b.costSource === 'hooks' ? ' (est.)' : ''}`],
    ['tokens in / out', `${c.a.tokensIn} / ${c.a.tokensOut}`, `${c.b.tokensIn} / ${c.b.tokensOut}`],
    ['duration', fmtMin(c.a.durationMs), fmtMin(c.b.durationMs)],
    ['prompts', String(c.a.prompts), String(c.b.prompts)],
    ['tool calls', String(c.a.toolCalls), String(c.b.toolCalls)],
    ['tool errors', String(c.a.errors), String(c.b.errors)],
    ['anomalies', String(Object.values(c.a.anomalies).reduce((x, y) => x + y, 0)), String(Object.values(c.b.anomalies).reduce((x, y) => x + y, 0))],
  ]
  const w = Math.max(...rows.map((r) => r[1].length), 1) + 2
  const lines = rows.map(([k, x, y]) => `${k.padEnd(16)}${x.padEnd(w)}${y}`)
  lines.push('', c.steps.skipped ?? `Tool steps: ${c.steps.shared} shared, ${c.steps.onlyA} only in A, ${c.steps.onlyB} only in B.`)
  return lines.join('\n') + '\n'
}

export function register(program: Command): void {
  const timeline = program
    .command('timeline')
    .description('Timeline canvas tools')

  timeline
    .command('compare <sessionA> <sessionB>')
    .description('Compare two sessions: cost, tokens, duration, tool errors and where their tool calls diverge')
    .option('--json', 'Print JSON')
    .action(async (a: string, b: string, opts: { json?: boolean }) => {
      try {
        const result = await compareSessions(scannerCompareDeps(defaultScanner), a, b)
        process.stdout.write(opts.json ? JSON.stringify(result, null, 2) + '\n' : formatComparison(result))
      } catch (err) {
        console.error(err instanceof CompareInputError ? err.message : `compare failed: ${(err as Error).message}`)
        process.exitCode = 1
      }
    })

  timeline
    .command('diff <sessionA> <sessionB>')
    .description('Show a side-by-side diff of two sessions in the browser canvas')
    .action((sessionA: string, sessionB: string) => {
      const url = `http://127.0.0.1:8080/?diff=${encodeURIComponent(sessionA)},${encodeURIComponent(sessionB)}`
      process.stdout.write(
        'Open the diff view in your browser:\n' +
        '  1. Run: sessiontrace serve\n' +
        '  2. Open: ' + url + '\n'
      )
    })
}
