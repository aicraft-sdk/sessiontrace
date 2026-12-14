/**
 * tokentracker patterns [--top N] [--session <id>] [--suggest-tags]
 *
 * N-gram pattern miner: slides a window of N=3,4,5,6 consecutive tool_name
 * values across timeline events and counts frequency.
 *
 * Output: table sorted by frequency desc — pattern | count | sessions
 *
 * --suggest-tags: for each top-10 pattern, suggest a tag string as a
 * confirm-prompt. NEVER auto-applies.
 */

import type { Command } from 'commander'
import { queryEvents } from '../timeline/index/query.js'
import { minePatterns, suggestTags } from '../optimize/patterns.js'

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
  const cmd = program
    .command('patterns')
    .description('Mine common N-gram tool call patterns across sessions')
    .option('--top <n>', 'show top N patterns (default: 20)', '20')
    .option('--session <id>', 'analyze only a single session')
    .option('--suggest-tags', 'suggest tags for top patterns (display only, never auto-applied)')
    .action(async (opts: { top?: string; session?: string; suggestTags?: boolean }) => {
      const top = parseInt(opts.top ?? '20', 10)
      if (!Number.isFinite(top) || top <= 0) {
        process.stderr.write('Error: --top must be a positive integer\n')
        process.exitCode = 1
        return
      }

      let events
      try {
        if (opts.session) {
          events = queryEvents({ sessions: [opts.session], limit: 100_000 })
        } else {
          events = queryEvents({ limit: 100_000 })
        }
      } catch (err) {
        process.stderr.write(`Error loading events: ${(err as Error).message}\n`)
        process.exitCode = 1
        return
      }

      if (events.length === 0) {
        process.stdout.write('No events found. Run `tokentracker reindex` to build the index.\n')
        return
      }

      const rows = minePatterns(events, {
        top,
        session: opts.session,
      })

      if (rows.length === 0) {
        process.stdout.write('No patterns found (need at least 3 consecutive tool calls per session).\n')
        return
      }

      // Print table
      const COL_PATTERN = 40
      const COL_COUNT = 8
      const COL_SESSIONS = 10

      const header =
        padEnd('Pattern', COL_PATTERN) +
        padEnd('Count', COL_COUNT) +
        padEnd('Sessions', COL_SESSIONS)
      const divider = '-'.repeat(COL_PATTERN + COL_COUNT + COL_SESSIONS)

      process.stdout.write(header + '\n')
      process.stdout.write(divider + '\n')
      for (const row of rows) {
        const line =
          padEnd(row.pattern, COL_PATTERN) +
          padEnd(String(row.count), COL_COUNT) +
          padEnd(String(row.sessions), COL_SESSIONS)
        process.stdout.write(line + '\n')
      }

      if (opts.suggestTags) {
        process.stdout.write('\n--- Tag suggestions (confirm-prompt, never auto-applied) ---\n')
        const suggestions = suggestTags(rows)
        for (const s of suggestions) {
          process.stdout.write(s + '\n')
        }
      }
    })

  void cmd
}
