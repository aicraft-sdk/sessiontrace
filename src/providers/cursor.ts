import { existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { warn } from '../fs-utils.js'

import { calculateCost } from '../models.js'
import { cursorIncludedCost, cursorIncludedRate, isCursorAutoModel } from './cursor-pricing.js'
import { dbFingerprint, readCachedResults, writeCachedResults, type DbFingerprint } from '../cursor-cache.js'
import { isSqliteAvailable, getSqliteLoadError } from '../sqlite.js'
import { resolveTimeFloor } from './cursor-db.js'
import type { CursorRunner, CursorTaskResult } from './cursor-runner.js'
import { defaultCursorRunner } from './cursor-worker-runner.js'
import { runCursorFlight } from './cursor-flight.js'
import type { Provider, SessionSource, SessionParser, SessionParserOptions, ParsedProviderCall } from './types.js'

const modelDisplayNames: Record<string, string> = {
  'claude-4.5-opus-high-thinking': 'Opus 4.5 (Thinking)',
  'claude-4-opus': 'Opus 4',
  'claude-4-sonnet-thinking': 'Sonnet 4 (Thinking)',
  'claude-4.5-sonnet-thinking': 'Sonnet 4.5 (Thinking)',
  'claude-4.6-sonnet': 'Sonnet 4.6',
  'composer-1': 'Composer 1',
  'grok-code-fast-1': 'Grok Code Fast',
  'gemini-3-pro': 'Gemini 3 Pro',
  'gpt-5.2-low': 'GPT-5.2 Low',
  'gpt-5.2': 'GPT-5.2',
  'gpt-5.1-codex-high': 'GPT-5.1 Codex',
  'gpt-5': 'GPT-5',
  'gpt-4.1': 'GPT-4.1',
  'default': 'Auto (est.)',
}

export function getCursorDbPath(): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
  }
  if (process.platform === 'win32') {
    return join(homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
  }
  return join(homedir(), '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
}

export interface CursorProviderDeps {
  /** Executes the SQLite work (default: a worker thread). Unit tests inject `inThreadRunner` or a fake. */
  runner?: CursorRunner
  /** Directory of cursor-results.json (default: ~/.cache/sessiontrace). */
  cacheDir?: string
  /** Clock for the time floor (default: Date.now). */
  now?: () => number
}

// The worker returns calls with costUSD 0: pricing (loadPricing, aliases) is main-thread module state.
// Auto and Cursor's included models (Composer, Grok) are priced at Cursor's overage rate (cursor-pricing.ts); other
// models at their list price, which is what Cursor bills for them.
export function priceCursorCall(call: ParsedProviderCall): ParsedProviderCall {
  const included = cursorIncludedCost(call.model, call.inputTokens, call.outputTokens, call.cacheReadInputTokens ?? 0)
  const costUSD = included ?? calculateCost(call.model, call.inputTokens, call.outputTokens, 0, 0, 0)
  return markCursorEstimate({ ...call, costUSD })
}

/**
 * Auto mode does not say which model ran, and Auto and the included models draw from the plan's pool: their price is
 * an estimate even when the token counts are exact. Applied to every call handed out, cached ones included.
 */
export function markCursorEstimate(call: ParsedProviderCall): ParsedProviderCall {
  return cursorIncludedRate(call.model) && !call.costIsEstimated ? { ...call, costIsEstimated: true } : call
}

// Last parse failure per database (a worker crash, a timeout, an out-of-memory, a locked or unreadable
// database), kept so the dashboard can say why Cursor is empty. A server shutdown abort is not a failure. A
// later successful parse clears it. Contract: the parser THROWS on every non-success outcome after recording
// it here, so callers (parser/providers.ts) can keep a stale result instead of storing an empty one.
type FailureReason = 'parse-failed' | 'busy' | 'cannot-open' | 'schema-mismatch' | 'sqlite-unavailable'
const parseFailures = new Map<string, { reason: FailureReason; message: string }>()
const lastSkippedRows = new Map<string, number>()

function recordFailure(dbPath: string, reason: FailureReason, message: string, cause?: unknown): Error {
  parseFailures.set(dbPath, { reason, message })
  process.stderr.write(`sessiontrace: Cursor ${reason}: ${message}\n`)
  return cause instanceof Error ? cause : new Error(message)
}

/** The failure of the last Cursor parse of the default database, if any (sync, no database access). */
export function getCursorParseFailure(dbPathOverride?: string): CursorDiagnostics | undefined {
  const dbPath = dbPathOverride ?? getCursorDbPath()
  const failure = parseFailures.get(dbPath)
  return failure ? { reason: failure.reason, dbPath, message: failure.message } : undefined
}

function createParser(
  source: SessionSource,
  seenKeys: Set<string>,
  options: SessionParserOptions | undefined,
  deps: CursorProviderDeps,
): SessionParser {
  const runner = deps.runner ?? defaultCursorRunner
  const now = deps.now ?? Date.now
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      // No main-thread sqlite probe: the task reports `sqlite-unavailable` itself (in the worker).
      const timeFloor = resolveTimeFloor(options?.lookbackStart, now())

      let calls = await readCachedResults(source.path, timeFloor, deps.cacheDir)
      if (!calls) {
        let result: CursorTaskResult
        let fp: DbFingerprint | null
        try {
          // The fingerprint is taken INSIDE the flight, before the parse starts, and travels with the result: a caller
          // that joins a running flight gets the leader's pair, never its own newer fingerprint with the leader's older
          // result. A write during the parse then makes the next lookup miss, so a torn read is never served twice.
          ;({ result, fp } = await runCursorFlight(`parse|${source.path}|${timeFloor}`, async (signal) => {
            const observed = await dbFingerprint(source.path)
            return { result: await runner({ kind: 'parse', dbPath: source.path, timeFloor }, signal), fp: observed }
          }))
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') throw err // shutdown: a quiet no-update
          throw recordFailure(source.path, 'parse-failed', err instanceof Error ? err.message : String(err), err)
        }
        if (result.status === 'sqlite-unavailable') throw recordFailure(source.path, 'sqlite-unavailable', result.message.split('\n')[0])
        if (result.status === 'busy') throw recordFailure(source.path, 'busy', `the Cursor database is locked (in use by Cursor); it will be retried: ${result.message}`)
        if (result.status === 'cannot-open') throw recordFailure(source.path, 'cannot-open', `cannot open the Cursor database: ${result.message}`)
        if (result.status === 'schema-mismatch') throw recordFailure(source.path, 'schema-mismatch', 'Cursor storage format not recognized. You may need to update sessiontrace.')
        parseFailures.delete(source.path)
        lastSkippedRows.set(source.path, result.skippedRows ?? 0)
        if (result.skippedRows) process.stderr.write(`sessiontrace: skipped ${result.skippedRows} unreadable Cursor entries\n`)
        calls = result.calls.map(priceCursorCall)
        if (fp) await writeCachedResults(source.path, calls, timeFloor, deps.cacheDir, fp)
      }

      for (const call of calls) {
        if (seenKeys.has(call.deduplicationKey)) continue
        seenKeys.add(call.deduplicationKey)
        yield priceCursorCall(call) // re-priced: a results cache can hold prices from an older rate
      }
    },
  }
}

export function createCursorProvider(dbPathOverride?: string, deps: CursorProviderDeps = {}): Provider {
  return {
    name: 'cursor',
    displayName: 'Cursor',

    modelDisplayName(model: string): string {
      return modelDisplayNames[model] ?? model
    },

    toolDisplayName(rawTool: string): string {
      return rawTool
    },

    async discoverSessions(): Promise<SessionSource[]> {
      if (!isSqliteAvailable()) {
        // Phase-1 only warns on provider load throws; this path is a
        // soft skip that previously left users with "cursor: 0" and
        // no idea why. Surface the same hint that report --provider
        // cursor would print to stderr in verbose mode.
        warn('cursor: skipped — ' + getSqliteLoadError().split('\n')[0])
        return []
      }

      const dbPath = dbPathOverride ?? getCursorDbPath()
      if (!existsSync(dbPath)) {
        warn(`cursor: db not found at ${dbPath}`)
        return []
      }

      return [{ path: dbPath, project: 'cursor', provider: 'cursor' }]
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>, options?: SessionParserOptions): SessionParser {
      return createParser(source, seenKeys, options, deps)
    },
  }
}

export const cursor = createCursorProvider()

// Diagnostic surface for the dashboard's Cursor banner. The dashboard
// strings the value through to the browser, which decides whether to render
// a banner with a CTA based on `reason`. Reasons mirror the failure modes
// already handled silently by the Cursor parser:
//   - 'ok'                — sqlite usable, db file present, schema recognised
//   - 'sqlite-unavailable' — better-sqlite3 not installed in this Node
//   - 'db-missing'        — sqlite usable, but the Cursor state db is absent
//   - 'schema-mismatch'   — db is present but doesn't look like a Cursor db
export type CursorDiagnosticReason =
  | 'ok'
  | 'sqlite-unavailable'
  | 'db-missing'
  | 'schema-mismatch'
  | 'parse-failed'     // the last parse (worker thread) failed: crash, timeout, memory limit
  | 'busy'             // the database is locked (Cursor holds it); retried later
  | 'cannot-open'      // the file cannot be opened
  | 'loading'          // the first parse is still running in the background

export interface CursorDiagnostics {
  reason: CursorDiagnosticReason
  message?: string
  dbPath?: string
  /** Rows skipped in the last parse because their value was not valid JSON. */
  skippedRows?: number
}

export async function getCursorDiagnostics(
  dbPathOverride?: string,
  deps: CursorProviderDeps = {},
): Promise<CursorDiagnostics> {
  if (!isSqliteAvailable()) {
    return {
      reason: 'sqlite-unavailable',
      message: getSqliteLoadError().split('\n')[0],
    }
  }
  const dbPath = dbPathOverride ?? getCursorDbPath()
  if (!existsSync(dbPath)) {
    return { reason: 'db-missing', dbPath, message: `Cursor database not found at ${dbPath}` }
  }
  const failure = parseFailures.get(dbPath)
  if (failure) return { reason: failure.reason, dbPath, message: failure.message }
  const runner = deps.runner ?? defaultCursorRunner
  const now = deps.now ?? Date.now
  try {
    // The schema check opens the database, so it runs where the parse runs (the worker), not here.
    const timeFloor = resolveTimeFloor(undefined, now())
    const result = await runCursorFlight(`diagnose|${dbPath}`, (signal) =>
      runner({ kind: 'diagnose', dbPath, timeFloor }, signal), { serialize: false })
    if (result.status === 'schema-mismatch') {
      return {
        reason: 'schema-mismatch',
        dbPath,
        message: 'Cursor storage format not recognized. You may need to update sessiontrace.',
      }
    }
    if (result.status === 'busy') {
      return { reason: 'busy', dbPath, message: `The Cursor database is locked (in use by Cursor): ${result.message}` }
    }
    if (result.status === 'cannot-open') {
      return { reason: 'cannot-open', dbPath, message: `Cannot open Cursor database: ${result.message}` }
    }
    if (result.status === 'sqlite-unavailable') {
      return { reason: 'sqlite-unavailable', message: result.message.split('\n')[0] }
    }
    const skippedRows = lastSkippedRows.get(dbPath)
    return { reason: 'ok', dbPath, ...(skippedRows ? { skippedRows } : {}) }
  } catch (err) {
    return {
      reason: 'parse-failed',
      dbPath,
      message: `Could not check the Cursor database: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
