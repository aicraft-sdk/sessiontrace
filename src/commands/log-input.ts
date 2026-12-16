import { statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defaultExcludeContext } from '../worklog/deps.js'
import { isExcludedPath, refFor, resolveProjectRoot, type ExcludeContext } from '../worklog/project-root.js'
import { ValidationError, cleanText, hasInvisible, validIsoUtc } from '../worklog/store.js'
import { readEnv } from '../env-names.js'

// Argument handling for `sessiontrace log` (split from log.ts to keep both small): everything that turns
// flags and the environment into validated event fields. Notes for the caller go to a `notes` list that the
// command prints on stderr AFTER the write succeeded; they never change an exit code.

export const MAX_RAW_TEXT = 4000
export const MAX_PROJECT_PATH = 1024
/** `--timestamp` may run at most this far ahead of the clock (clock skew is fine, a typo of a year is not). */
export const MAX_FUTURE_MS = 24 * 60 * 60_000
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})?$/

/** The slice of the command's I/O that argument handling needs. */
export interface InputIo {
  env: NodeJS.ProcessEnv
  cwd: () => string
  now: () => Date
  /** Test seam: does the project directory exist (default: stat; an unreadable one counts as existing). */
  pathExists?: (path: string) => boolean
  /** Test seam: the exclusion rules (default: the same rules `serve` applies, from worklog/deps.ts). */
  exclude?: () => ExcludeContext
}

export interface CommonOpts {
  summary?: string
  source?: string
  sessionId?: string
  projectPath?: string
  timestamp?: string
  store?: string
  eventId?: string
}

export function rawText(value: string | undefined, label: string): string | undefined {
  if (value !== undefined && value.length > MAX_RAW_TEXT) throw new ValidationError('too-long', `${label} is too long (over ${MAX_RAW_TEXT} characters)`)
  return value
}

export function required(value: string | undefined, label: string): string {
  const text = rawText(value, label)
  if (text === undefined || cleanText(text) === '') throw new ValidationError('missing', `${label} is required`)
  return text
}

export function sourceTool(opts: CommonOpts, env: NodeJS.ProcessEnv): string {
  const chosen = opts.source
    ?? readEnv('LOG_SOURCE', env)
    ?? (env['CLAUDECODE'] === '1' ? 'claude' : undefined)
    ?? (env['CURSOR_AGENT'] || env['CURSOR_TRACE_ID'] ? 'cursor' : undefined)
    ?? 'unknown'
  const tool = chosen.toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return tool === '' ? 'unknown' : tool
}

export function sessionId(opts: CommonOpts, env: NodeJS.ProcessEnv, notes: string[]): string | undefined {
  if (opts.sessionId !== undefined) return opts.sessionId // an invalid flag is the caller's error: the store rejects it (exit 2)
  const fromEnv = env['CLAUDE_CODE_SESSION_ID']
  if (fromEnv === undefined) return undefined
  if (SESSION_ID.test(fromEnv)) return fromEnv
  // An unusable ambient id is dropped: the environment must never make a report fail, but the caller should know.
  notes.push('ignoring CLAUDE_CODE_SESSION_ID: it is not a valid session id (letters, digits and _ . : - only), so this entry is not attached to a session')
  return undefined
}

const BAD_TIMESTAMP = '--timestamp must be an ISO 8601 instant in UTC such as 2026-10-01T09:00:00Z (an explicit offset like +02:00 is also accepted)'

/**
 * Normalizes `--timestamp`. A `Z` time is passed on as written so the store's validator (round-trip check)
 * rejects impossible dates such as 2026-02-30; a time with an explicit offset is converted to UTC after the same
 * check on its wall-clock fields; a time with no zone at all is refused, because this command speaks UTC.
 */
export function parseTimestamp(raw: string): string {
  const m = TIMESTAMP.exec(raw)
  if (!m) throw new ValidationError('bad-timestamp', BAD_TIMESTAMP)
  const [, wall, fraction, zone] = m as unknown as [string, string, string | undefined, string | undefined]
  if (zone === undefined) {
    throw new ValidationError('bad-timestamp', `--timestamp has no UTC offset: write it in UTC such as ${wall}Z, or add an explicit offset like +02:00`)
  }
  const ms = (fraction ?? '').slice(0, 4)
  if (zone === 'Z') {
    const utc = `${wall}${ms}Z`
    if (validIsoUtc(utc) === null) throw new ValidationError('bad-timestamp', BAD_TIMESTAMP)
    return utc
  }
  const sign = zone.startsWith('-') ? -1 : 1
  const digits = zone.slice(1).replace(':', '')
  const hours = Number(digits.slice(0, 2))
  const minutes = Number(digits.slice(2))
  if (hours > 23 || minutes > 59) throw new ValidationError('bad-timestamp', BAD_TIMESTAMP)
  const wallMs = Date.parse(`${wall}${ms}Z`)
  if (Number.isNaN(wallMs) || new Date(wallMs).toISOString().slice(0, 19) !== wall) throw new ValidationError('bad-timestamp', BAD_TIMESTAMP)
  return new Date(wallMs - sign * (hours * 60 + minutes) * 60_000).toISOString()
}

/** The event time: now, or `--timestamp` (never more than MAX_FUTURE_MS ahead of now). */
export function resolveTimestamp(opts: CommonOpts, io: InputIo): string {
  if (opts.timestamp === undefined) return io.now().toISOString()
  const text = parseTimestamp(opts.timestamp)
  const ms = Date.parse(text)
  if (!Number.isNaN(ms) && ms > io.now().getTime() + MAX_FUTURE_MS) {
    throw new ValidationError('bad-timestamp', '--timestamp is more than 24 hours in the future')
  }
  return text
}

/** `--event-id`: an idempotency key, so a retry after a failed write cannot add a second event. */
export function parseEventId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  if (!UUID.test(raw)) throw new ValidationError('bad-event-id', '--event-id must be a UUID such as 3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f')
  return raw.toLowerCase()
}

function defaultPathExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return !(code === 'ENOENT' || code === 'ENOTDIR')
  }
}

/** Advisory only: when the rules cannot be built (a filesystem fault), the note is skipped rather than failing the write. */
function isExcluded(io: InputIo, ...paths: string[]): boolean {
  try {
    const rules = (io.exclude ?? defaultExcludeContext)()
    return paths.some((p) => isExcludedPath(p, rules))
  } catch (err) {
    if (!/^E[A-Z0-9]+$/.test((err as NodeJS.ErrnoException).code ?? '')) throw err
    return false
  }
}

export function resolveProject(opts: CommonOpts, io: InputIo, notes: string[]): { name: string; path: string } {
  const raw = opts.projectPath ?? io.cwd()
  if (raw.length === 0 || raw.length > MAX_PROJECT_PATH || hasInvisible(raw)) {
    throw new ValidationError('bad-project', `--project-path must be a path of at most ${MAX_PROJECT_PATH} characters without control or invisible characters`)
  }
  const abs = resolve(io.cwd(), raw)
  if (dirname(abs) === abs) throw new ValidationError('bad-project', '--project-path must not be the filesystem root')
  let ref = refFor(abs)
  try {
    ref = resolveProjectRoot(abs)
  } catch (err) {
    // A path the probe cannot read (loop, permissions) is still a project: report it under its own name.
    if (!/^E[A-Z0-9]+$/.test((err as NodeJS.ErrnoException).code ?? '')) throw err
  }
  if (!(io.pathExists ?? defaultPathExists)(abs)) notes.push(`project path ${abs} does not exist; the entry is recorded anyway`)
  if (isExcluded(io, ref.path, abs)) {
    notes.push(`project ${ref.path} is excluded from the work log (temporary or agent directory, or a configured exclusion): the entry is recorded but will not be shown`)
  }
  return { name: ref.name, path: ref.path }
}
