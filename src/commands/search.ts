/**
 * sessiontrace search <query> — find text across every session (prompts, tool calls, tool output).
 * Reads the session scanner, so it works with or without hooks and covers Claude Code and Cursor.
 */
import type { Command } from 'commander'
import { getDateRange } from './_shared.js'
import { defaultScanner } from '../timeline/session-scan.js'
import { resolveScope } from '../mcp/view.js'
import { SearchQueryError, searchSessions, type SessionSearchResult } from '../timeline/session-search.js'

const PERIODS = ['today', 'week', '30days', 'month', 'all']

export function formatSearch(r: SessionSearchResult): string {
  if (r.sessions.length === 0) {
    return `No matches for "${r.query}" in ${r.scanned} of ${r.candidates} sessions.\n`
  }
  const lines: string[] = []
  for (const s of r.sessions) {
    lines.push(`${s.sessionId}  ${s.provider}  ${s.lastTs.slice(0, 16).replace('T', ' ')}  ${s.matches} ${s.matches === 1 ? 'match' : 'matches'}`)
    lines.push(`  ${s.cwd || s.projectId}`)
    for (const h of s.hits) lines.push(`  [${h.kind}${h.tool && h.kind !== 'tool' ? ' ' + h.tool : ''}] ${h.text}`)
    lines.push('')
  }
  lines.push(`${r.sessions.length} ${r.sessions.length === 1 ? 'session' : 'sessions'} with matches, ${r.scanned} of ${r.candidates} searched${r.truncated ? ' (stopped early: narrow --period or --project to search the rest)' : ''}.`)
  return lines.join('\n') + '\n'
}

export function register(program: Command): void {
  program
    .command('search <query>')
    .description('Find text across all your sessions (prompts, tool calls and output), newest first')
    .option('--period <period>', `Limit to a period: ${PERIODS.join(', ')}`, 'month')
    .option('--provider <provider>', 'all, claude or cursor', 'all')
    .option('--project <text>', 'Only projects whose path contains this text')
    .option('--tool <name>', 'Only this tool (repeatable)', (v: string, prev: string[]) => [...prev, v], [] as string[])
    .option('--errors', 'Only failed tool calls')
    .option('--limit <n>', 'Most sessions to list', '30')
    .option('--json', 'Print JSON')
    .action(async (query: string, opts: { period: string; provider: string; project?: string; tool: string[]; errors?: boolean; limit: string; json?: boolean }) => {
      if (!PERIODS.includes(opts.period)) { console.error(`--period must be one of ${PERIODS.join(', ')}`); process.exitCode = 1; return }
      if (!['all', 'claude', 'cursor'].includes(opts.provider)) { console.error('--provider must be all, claude or cursor'); process.exitCode = 1; return }
      const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 300)
      try {
        const result = await searchSessions(
          {
            summaries: () => defaultScanner.summaries(),
            sessionEvents: (id, signal) => defaultScanner.timeline({ session: id }, { signal }),
          },
          {
            query,
            ...(opts.period !== 'all' ? { since: getDateRange(opts.period).range.start.toISOString() } : {}),
            provider: opts.provider as 'all' | 'claude' | 'cursor',
            ...(opts.project ? { scope: resolveScope(opts.project, null) } : {}),
            ...(opts.tool.length ? { tools: opts.tool } : {}),
            errorsOnly: opts.errors === true,
            maxResults: limit,
          },
        )
        process.stdout.write(opts.json ? JSON.stringify(result, null, 2) + '\n' : formatSearch(result))
      } catch (err) {
        console.error(err instanceof SearchQueryError ? err.message : `search failed: ${(err as Error).message}`)
        process.exitCode = 1
      }
    })
}
