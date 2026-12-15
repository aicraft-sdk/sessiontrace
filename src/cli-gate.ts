import type { Command } from 'commander'
import { skipsGlobalSetup } from './commands/log.js'
import { pathProblem, type LegacyMove } from './paths.js'

// The CLI's pre-action gate: with an empty or relative HOME, or a TOKENTRACKER_CACHE_DIR / TOKENTRACKER_CONFIG_DIR
// that is neither absolute nor `~/`-relative, nearly every command would read or write relative to the working
// directory (./.cache, ./.config, ./.claude). So it refuses instead. `sessiontrace log` is exempt from the gate: it
// needs no provider data and works with explicit paths (--store / TOKENTRACKER_WORKLOG_FILE). When it has to
// resolve the DEFAULT report log path from an unusable HOME or an invalid TOKENTRACKER_CONFIG_DIR it fails fast
// itself (exit 1, one plain line, nothing written), see commands/log.ts.

/**
 * Commands the gate never refuses. `hook-handler` runs on every Claude Code tool call and must never fail the host:
 * it reads only the timeline dir and index db (HOME or TOKENTRACKER_TIMELINE_DIR / TOKENTRACKER_INDEX_DB) and never
 * the cache or config override, so a bad override must not silently stop capture. With an unusable HOME and no
 * explicit timeline dir it skips capture quietly (exit 0, nothing written anywhere).
 */
const GATE_EXEMPT_COMMANDS = new Set(['hook-handler'])

/** What stops this command from running (undefined = nothing, or the `log` and `hook-handler` commands, which never need the gate). */
export function globalSetupProblem(actionCommand: Command): string | undefined {
  if (skipsGlobalSetup(actionCommand) || GATE_EXEMPT_COMMANDS.has(actionCommand.name())) return undefined
  return pathProblem()
}

export type GateIo = { write: (text: string) => unknown; exit: (code: number) => unknown }

const processIo: GateIo = {
  write: (text) => process.stderr.write(text),
  exit: (code) => process.exit(code),
}

/** Prints `sessiontrace: <problem>` and exits 1 when `globalSetupProblem` finds one. */
export function refuseUnusablePaths(actionCommand: Command, io: GateIo = processIo): void {
  const problem = globalSetupProblem(actionCommand)
  if (problem === undefined) return
  io.write(`sessiontrace: ${problem}\n`)
  io.exit(1)
}

/** One stderr line per folder moved to its sessiontrace name, or left in place because the move failed. */
export function noteLegacyMoves(moves: LegacyMove[], io: Pick<GateIo, 'write'> = processIo): void {
  for (const m of moves) {
    if (m.result === 'moved') io.write(`sessiontrace: moved ${m.from} to ${m.to} (a link stays at the old path)\n`)
    else if (m.result === 'failed') io.write(`sessiontrace: could not move ${m.from} to ${m.to} (${m.error}); still using ${m.from}\n`)
  }
}
