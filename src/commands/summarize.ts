/**
 * tokentracker summarize <sessionId> [--all] [--no-cache]
 *
 * Generates an AI summary of a session by shelling out to the user's
 * existing AI CLI (cursor or claude). No ANTHROPIC_API_KEY required.
 *
 * Detection order (when summaryCli = "auto" in config):
 *   cursor → claude  (first found on PATH wins)
 *
 * Cache: ~/.cache/tokentracker/summaries/<sessionId>.md (atomic tmp+rename)
 */

import type { Command } from 'commander'
import { detectSummaryCli, generateSummary, getCachedSummary } from '../ai/summary.js'
import { readConfig } from '../config.js'
import { queryEvents } from '../timeline/index/query.js'

// ---------------------------------------------------------------------------
// register
// ---------------------------------------------------------------------------
export function register(program: Command): void {
  const cmd = program
    .command('summarize [sessionId]')
    .description('Generate an AI summary of a session using your existing AI CLI (cursor or claude)')
    .option('--all', 'summarize all sessions that lack a cached summary')
    .option('--no-cache', 'skip cache check and always invoke CLI')
    .action(async (sessionId: string | undefined, opts: { all?: boolean; cache?: boolean }) => {
      const config = await readConfig()
      const cfgCli = (config as Record<string, unknown>)['summaryCli'] as string | undefined
      const summaryCli = (cfgCli === 'cursor' || cfgCli === 'claude' || cfgCli === 'auto')
        ? cfgCli : 'auto'

      const cli = await detectSummaryCli(summaryCli as 'auto' | 'cursor' | 'claude', undefined)
      if (!cli) {
        process.stderr.write(
          'No supported AI CLI found. Install Cursor (https://cursor.sh) or Claude Code (npm install -g @anthropic-ai/claude-code)\n'
        )
        process.exitCode = 1
        return
      }

      if (opts.all) {
        // Summarize all sessions without a cached summary
        let sessions: string[]
        try {
          const events = queryEvents({ limit: 100_000 })
          const sessSet = new Set(events.map(e => e.sessionId))
          sessions = [...sessSet]
        } catch (err) {
          process.stderr.write(`Error loading sessions: ${(err as Error).message}\n`)
          process.exitCode = 1
          return
        }

        // M4 — zero sessions guard: avoid misleading "already cached" message
        if (sessions.length === 0) {
          process.stdout.write('No sessions found. Run `tokentracker reindex` to build the index.\n')
          return
        }

        let done = 0
        for (const sid of sessions) {
          const useCache = opts.cache !== false
          if (useCache) {
            const cached = await getCachedSummary(sid)
            if (cached !== null) {
              // Already cached
              continue
            }
          }
          try {
            const events = queryEvents({ sessions: [sid], limit: 10_000 })
            process.stdout.write(`Summarizing ${sid}...\n`)
            const summary = await generateSummary(cli, sid, events)
            process.stdout.write(summary + '\n\n')
            done++
          } catch (err) {
            process.stderr.write(`Error summarizing ${sid}: ${(err as Error).message}\n`)
            process.exitCode = 1
          }
        }
        if (done === 0) {
          process.stdout.write('All sessions already have cached summaries.\n')
        }
        return
      }

      if (!sessionId) {
        process.stderr.write('Error: sessionId is required (or use --all)\n')
        process.exitCode = 1
        return
      }

      // Check cache unless --no-cache
      const useCache = opts.cache !== false
      if (useCache) {
        const cached = await getCachedSummary(sessionId)
        if (cached !== null) {
          process.stdout.write(cached + '\n')
          return
        }
      }

      // Generate summary
      try {
        const events = queryEvents({ sessions: [sessionId], limit: 10_000 })
        if (events.length === 0) {
          process.stderr.write(`No events found for session ${sessionId}\n`)
          process.exitCode = 1
          return
        }
        const summary = await generateSummary(cli, sessionId, events)
        process.stdout.write(summary + '\n')
      } catch (err) {
        process.stderr.write(`Error generating summary: ${(err as Error).message}\n`)
        process.exitCode = 1
      }
    })

  void cmd
}
