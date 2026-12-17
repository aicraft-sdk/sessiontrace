import type { Command } from 'commander'
import chalk from 'chalk'
import { computeContextUsage, CONTEXT_WARN_THRESHOLD, CONTEXT_CRITICAL_THRESHOLD } from '../context-usage.js'
import type { ContextUsageView } from '../context-usage.js'

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const RING_WIDTH = 10

function formatK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) {
    const k = (n / 1000).toFixed(1)
    if (Number(k) < 1000) return `${k}K`
    return `${(n / 1_000_000).toFixed(1)}M`
  }
  return String(n)
}

function renderRing(percent: number): string {
  const filled = Math.min(RING_WIDTH, Math.max(0, Math.round(percent * RING_WIDTH)))
  const empty = RING_WIDTH - filled
  return `[${'▓'.repeat(filled)}${'░'.repeat(empty)}]`
}

const CATEGORY_LABELS: Record<string, string> = {
  systemPrompt: 'System prompt',
  tools: 'Tools',
  rules: 'Rules',
  skills: 'Skills',
  mcp: 'MCP',
  subagents: 'Subagents',
  summarizedConversation: 'Summarized conv.',
  conversation: 'Conversation',
}

// ---------------------------------------------------------------------------
// Exported helpers (for testing)
// ---------------------------------------------------------------------------

/**
 * Parse the --watch option value into an interval in seconds, or null for one-shot.
 *
 * Commander represents:
 *   --watch       → true  (boolean flag, no value provided)
 *   --watch 10    → "10" (string value)
 *   (absent)      → false | undefined
 */
export function parseWatchInterval(watch: boolean | string | undefined): number | null {
  if (watch === false || watch === undefined) return null
  if (watch === true) return 5
  const parsed = parseInt(String(watch), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`--watch interval must be a positive integer, got: ${watch}`)
  }
  return parsed
}

export function renderView(view: ContextUsageView): string {
  const pct = Math.round(view.percentFull * 100)
  const ring = renderRing(view.percentFull)
  const header = view.sessionPath
    ? `Context — ${view.source} (${view.sessionPath})`
    : `Context — ${view.source}`

  // Colorize percent and ring based on threshold
  let pctRingStr: string
  if (view.percentFull >= CONTEXT_CRITICAL_THRESHOLD) {
    pctRingStr = chalk.red(`${pct}% ${ring}`)
  } else if (view.percentFull >= CONTEXT_WARN_THRESHOLD) {
    pctRingStr = chalk.yellow(`${pct}% ${ring}`)
  } else {
    pctRingStr = `${pct}% ${ring}`
  }

  const lines: string[] = []
  lines.push(header)
  lines.push(` ${pctRingStr} ${formatK(view.total)} / ${formatK(view.modelContext)} tokens (estimated)`)

  const sorted = [...view.segments].sort((a, b) => b.tokens - a.tokens)
  for (const seg of sorted) {
    const label = CATEGORY_LABELS[seg.category] ?? seg.category
    const segPct = view.total > 0 ? Math.round((seg.tokens / view.total) * 100) : 0
    const noteStr = seg.note ? `  [${seg.note}]` : ''
    lines.push(`  ${label.padEnd(22)} ${formatK(seg.tokens).padStart(6)}  ${String(segPct).padStart(2)}%${noteStr}`)
  }

  return lines.join('\n')
}

/**
 * Fast, single-line context gauge suitable for a Claude Code `statusLine` command,
 * e.g. `⬛ 62% · 124.0K/200.0K`. Colored using the same warn/critical thresholds as renderView.
 */
export function renderStatusline(view: ContextUsageView): string {
  const pct = Math.round(view.percentFull * 100)
  const text = `⬛ ${pct}% · ${formatK(view.total)}/${formatK(view.modelContext)}`
  if (view.percentFull >= CONTEXT_CRITICAL_THRESHOLD) return chalk.red(text)
  if (view.percentFull >= CONTEXT_WARN_THRESHOLD) return chalk.yellow(text)
  return text
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

export function register(program: Command): void {
  program
    .command('context')
    .description('Show Cursor-style context usage breakdown (8-category ring + tray)')
    .option('--project <path>', 'Project directory to scan (default: current directory)')
    .option('--source <source>', 'Source: claude | agent-loop | all', 'all')
    .option('--session <jsonl>', 'Explicit Claude session JSONL path')
    .option('--model-context <n>', 'Model context window size (default 200000)', '200000')
    .option('--json', 'Output full ContextUsage object as JSON')
    .option('--statusline', 'Print a single-line gauge (e.g. for a Claude Code statusLine command) and exit')
    .option('--watch [seconds]', 'Re-run on interval and reprint (default 5s). Exits non-zero if context was critical (>=90%).')
    .action(
      async (opts: {
        project?: string
        source?: string
        session?: string
        modelContext?: string
        json?: boolean
        statusline?: boolean
        watch?: boolean | string
      }) => {
        try {
          const source = (opts.source ?? 'all') as 'claude' | 'agent-loop' | 'all'
          const modelContext = parseInt(opts.modelContext ?? '200000', 10)
          if (!Number.isFinite(modelContext) || modelContext <= 0) {
            console.error('sessiontrace context: --model-context must be a positive integer')
            process.exit(1)
          }
          const projectPath = opts.project ?? process.cwd()

          // --statusline: single-line gauge, ignores --json/--watch
          if (opts.statusline) {
            const usage = await computeContextUsage({
              projectPath,
              source,
              sessionPath: opts.session,
              modelContext,
            })
            const view = usage.views[0]
            console.log(view ? renderStatusline(view) : '⬛ no data')
            return
          }

          // --json + --watch: ignore watch, emit one JSON snapshot and exit
          if (opts.json) {
            const usage = await computeContextUsage({
              projectPath,
              source,
              sessionPath: opts.session,
              modelContext,
            })
            console.log(JSON.stringify(usage, null, 2))
            return
          }

          const watchInterval = parseWatchInterval(opts.watch)

          // One-shot mode
          if (watchInterval === null) {
            const usage = await computeContextUsage({
              projectPath,
              source,
              sessionPath: opts.session,
              modelContext,
            })
            const panels = usage.views.map(renderView)
            console.log(panels.join('\n\n'))
            return
          }

          // Watch mode
          let criticalEverCrossed = false
          let bellEmitted = false

          const runOnce = async () => {
            const usage = await computeContextUsage({
              projectPath,
              source,
              sessionPath: opts.session,
              modelContext,
            })

            const anyViewCritical = usage.views.some(
              (v) => v.percentFull >= CONTEXT_CRITICAL_THRESHOLD,
            )

            if (anyViewCritical && !bellEmitted) {
              if (process.stdout.isTTY) process.stdout.write('\x07') // bell
              bellEmitted = true
            }
            if (anyViewCritical) {
              criticalEverCrossed = true
            }

            // Clear screen + move to home (TTY only — skip for piped output)
            if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H')

            // Timestamp header
            const now = new Date()
            const ts = now.toLocaleTimeString()
            console.log(`Context watch — refreshing every ${watchInterval}s  [${ts}]`)
            console.log('')

            const panels = usage.views.map(renderView)
            console.log(panels.join('\n\n'))
          }

          // First run immediately
          await runOnce()

          // Set up interval
          let consecutiveFailures = 0
          const intervalId = setInterval(() => {
            void (async () => {
              try {
                await runOnce()
                consecutiveFailures = 0
              } catch (err) {
                consecutiveFailures++
                const msg = err instanceof Error ? err.message : String(err)
                console.error(`sessiontrace context: ${msg}`)
                if (consecutiveFailures >= 3) {
                  clearInterval(intervalId)
                  process.removeListener('SIGINT', sigintHandler)
                  process.exit(1)
                }
              }
            })()
          }, watchInterval * 1000)

          // Handle Ctrl+C — stored so it can be removed to prevent accumulation
          const sigintHandler = () => {
            process.removeListener('SIGINT', sigintHandler)
            clearInterval(intervalId)
            if (criticalEverCrossed) {
              console.error(
                chalk.red(
                  `\nContext was CRITICAL (>=${Math.round(CONTEXT_CRITICAL_THRESHOLD * 100)}%) during this watch session.`,
                ),
              )
              process.exit(2)
            }
            process.exit(0)
          }
          process.on('SIGINT', sigintHandler)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.error(`sessiontrace context: ${msg}`)
          process.exit(1)
        }
      },
    )
}
