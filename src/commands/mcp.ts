import type { Command } from 'commander'
import { resolve } from 'node:path'
import { readConfig } from '../config.js'
import { setModelAliases } from '../models.js'
import { usableHome } from '../paths.js'
import { McpServer, serveStdio } from '../mcp/protocol.js'
import { buildTools, type ToolDeps } from '../mcp/tools.js'
import { defaultScanner } from '../timeline/session-scan.js'
import { loadTrackerProjects } from '../timeline/server-tracker.js'
import { queryEvents } from '../timeline/index/query.js'
import { sessionCost } from '../timeline/session-cost.js'
import { detectAnomalies } from '../timeline/anomalies.js'
import { isCursorLoading } from '../parser/providers.js'
import { getCursorParseFailure } from '../providers/cursor.js'
import { shutdownCursorParsing } from '../providers/cursor-flight.js'
import { exitWhenWorkersAllow } from './serve-exit.js'

// `sessiontrace mcp`: a Model Context Protocol server on stdio, so an agent can ask about its own sessions (what it
// did, why it failed, what it cost). The agent's client starts it; it stops when the client closes its stdin.

export const MCP_INSTRUCTIONS = [
  'sessiontrace reads the local record of AI coding agent sessions (Claude Code, Cursor, Codex and others) on this machine.',
  'Use get_session (no arguments) to see what the current session did, which tool calls failed, whether it hit API errors, retry loops or compactions, and what it cost.',
  'Use list_sessions to find other sessions, session_timeline to page through one, search_events to find a command or error across sessions, cost_summary for spend.',
  'Results default to the project you run in; pass project: "*" for all projects. Costs are USD at API list prices; estimatedUSD marks the part that is an estimate (Cursor without exact counts or in Auto mode).',
  'Text from sessions is returned as short snippets with secret-looking values redacted.',
].join(' ')

/**
 * The project the agent works in. Claude Code passes CLAUDE_PROJECT_DIR to the servers it starts; other clients can set
 * SESSIONTRACE_PROJECT_DIR (Cursor: "${workspaceFolder}"). Otherwise the working directory, unless it is the home or
 * root directory, which some clients use when they start servers outside any project: then there is no default.
 */
export function defaultProjectFrom(env: Record<string, string | undefined>, cwd: string, home: string | null): string | null {
  const fromEnv = env['SESSIONTRACE_PROJECT_DIR']?.trim() || env['CLAUDE_PROJECT_DIR']?.trim()
  if (fromEnv && !fromEnv.includes('${')) return resolve(fromEnv)
  const dir = resolve(cwd)
  if (dir === resolve('/') || (home && dir === resolve(home))) return null
  return dir
}

export function engineDeps(defaultProject: string | null): ToolDeps {
  return {
    summaries: () => defaultScanner.summaries(),
    sessionEvents: (sessionId, signal) => defaultScanner.timeline({ session: sessionId }, { signal }),
    costProjects: (period) => loadTrackerProjects(period, 'all'),
    searchIndex: (filter) => queryEvents(filter),
    // Step costs from the transcript, as the timeline's anomalies use them.
    anomalies: async (events, sessionId) => {
      const { costMap } = await sessionCost(sessionId, events)
      return detectAnomalies(events, new Map([...costMap.entries()].map(([k, v]) => [k, { costUSD: v.costUSD }])))
    },
    stepCost: (sessionId, events) => sessionCost(sessionId, events),
    cursorStatus: () => {
      if (isCursorLoading()) return 'Cursor data is still loading in the background; ask again in a minute for Cursor sessions and costs.'
      const failure = getCursorParseFailure()
      return failure ? `Cursor data could not be read (${failure.reason}): ${failure.message}` : undefined
    },
    defaultProject,
    now: () => Date.now(),
  }
}

export function register(program: Command): void {
  program
    .command('mcp')
    .description('Run an MCP server on stdio so coding agents can ask about their sessions (read-only, local)')
    .action(async () => {
      // stdout carries the protocol and nothing else: anything else that prints (a warning deep in a provider) goes to stderr.
      const protocolOut = { write: process.stdout.write.bind(process.stdout) }
      const toStderr = (...args: unknown[]): void => { process.stderr.write(`${args.map(String).join(' ')}\n`) }
      console.log = toStderr
      console.info = toStderr
      console.debug = toStderr
      process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write

      try {
        const config = await readConfig()
        setModelAliases(config.modelAliases ?? {})
      } catch (err) {
        toStderr(`sessiontrace mcp: could not read the config (${(err as Error).message}); continuing without model aliases`)
      }

      const server = new McpServer({
        name: 'sessiontrace',
        title: 'sessiontrace',
        version: program.version() ?? '0.0.0',
        instructions: MCP_INSTRUCTIONS,
        tools: buildTools(engineDeps(defaultProjectFrom(process.env, process.cwd(), usableHome()))),
        log: toStderr,
      })

      let leaving = false
      const leave = (): void => {
        if (leaving) return
        leaving = true
        server.abortAll()
        shutdownCursorParsing()
        void exitWhenWorkersAllow(0)
      }
      process.on('SIGINT', leave)
      process.on('SIGTERM', leave)
      process.on('SIGHUP', leave)
      await serveStdio(server, process.stdin, protocolOut)
      leave()
    })
}
