import { randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { cleanText, hasInvisible } from './scrub.js'
import { isAbsolute } from 'node:path'
import { MAX_RMW_BYTES, lockedAppendIf, openNoFollow, lockedAppendLine, type LockOptions } from './store-protocol.js'
import type { LogProblem, WorklogEvent } from './types.js'

// Agent-written report log (Decisions 4 and 6): append-only JSONL, one event per
// line. Writers validate and sanitize; readers tolerate everything (a crashed
// writer's partial tail, hand edits, future versions) and never throw on content.
// The report log path itself comes from worklog/deps.ts (the only env reader).

export const EVENT_KINDS = ['task.started', 'task.reported', 'task.archived'] as const
export const MAX_TITLE = 120
export const MAX_SUMMARY = 500
export const MAX_PATH = 1024
const MAX_NAME = 200
const MAX_TOOL = 64
const MAX_SESSION_ID = 128
/** A stored line longer than this is a corrupt or hand-made line, never one of ours (the writer caps events far below it). */
export const MAX_READ_LINE = 64 * 1024

export class ValidationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ValidationError'
    this.code = code
  }
}

/** A state check inside the lock refused the write: 2 = unknown task, 3 = task archived. */
export class TaskStateError extends Error {
  readonly code: 2 | 3
  constructor(code: 2 | 3, message: string) {
    super(message)
    this.name = 'TaskStateError'
    this.code = code
  }
}

/** What a caller supplies; schemaVersion is fixed, id is generated unless given. */
export interface NewEvent {
  id?: string
  taskID: string
  timestamp: string
  kind: WorklogEvent['kind']
  project: { name: string; path: string }
  taskTitle?: string
  source: { tool: string; sessionID?: string }
  summary?: string
}

export type StateCheck =
  | { ok: true }
  | { ok: false; code: 2 | 3; message: string }
  | { ok: 'skip' }

export interface ParsedLog { events: WorklogEvent[]; problems: LogProblem[]; truncatedTail: boolean }

export function newTaskId(): string {
  return `task_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
}

export { cleanText, hasInvisible, scrubText } from './scrub.js'

const codePoints = (s: string): number => [...s].length

function limited(raw: string | undefined, max: number, code: string, label: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw new ValidationError(code, `${label} must be text`)
  const t = cleanText(raw)
  if (codePoints(t) > max) throw new ValidationError(code, `${label} is ${codePoints(t)} characters; the limit is ${max}`)
  return t === '' ? undefined : t
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const TASK_ID = /^[A-Za-z0-9_.:-]{1,64}$/
const TOOL = /^[A-Za-z0-9_.:-]{1,64}$/
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/

/** The writer's timestamp rule: `...Z` UTC, and the instant must print back as written (no 2026-02-30 rollover). */
export function validIsoUtc(ts: unknown): string | null {
  if (typeof ts !== 'string' || !ISO_UTC.test(ts)) return null
  const ms = Date.parse(ts)
  if (Number.isNaN(ms)) return null
  const iso = new Date(ms).toISOString()
  // V8 rolls 2026-02-30 over to March 2: only an instant that prints back as written is a real date.
  return iso.slice(0, 19) === ts.slice(0, 19) ? iso : null
}

/** Validates and normalizes a caller's event into the exact stored shape (Decision 4 keys only). */
export function toStoredEvent(input: NewEvent): WorklogEvent {
  if (!(EVENT_KINDS as readonly string[]).includes(input.kind)) throw new ValidationError('bad-kind', `kind must be one of ${EVENT_KINDS.join(', ')}`)
  const timestamp = validIsoUtc(input.timestamp)
  if (!timestamp) throw new ValidationError('bad-timestamp', 'timestamp must be an ISO 8601 UTC instant such as 2026-10-01T09:00:00Z')
  if (typeof input.taskID !== 'string' || !TASK_ID.test(input.taskID)) throw new ValidationError('bad-task-id', 'task id must be 1-64 characters of letters, digits and _ . : -')
  const path = input.project?.path
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH || hasInvisible(path) || !isAbsolute(path)) {
    throw new ValidationError('bad-project', `project path must be an absolute path of at most ${MAX_PATH} characters without control or invisible characters`)
  }
  const name = limited(input.project.name, MAX_NAME, 'bad-project', 'project name') ?? path
  const tool = input.source?.tool
  if (typeof tool !== 'string' || !TOOL.test(tool)) throw new ValidationError('bad-source', `source tool must be 1-${MAX_TOOL} characters of letters, digits and _ . : -`)
  const sessionID = input.source.sessionID
  if (sessionID !== undefined && (typeof sessionID !== 'string' || !SESSION_ID.test(sessionID))) {
    throw new ValidationError('bad-source', `session id must be 1-${MAX_SESSION_ID} characters of letters, digits and _ . : -`)
  }
  const taskTitle = limited(input.taskTitle, MAX_TITLE, 'title-too-long', 'title')
  const summary = limited(input.summary, MAX_SUMMARY, 'summary-too-long', 'summary')
  return {
    schemaVersion: 1,
    id: input.id ?? randomUUID(),
    taskID: input.taskID,
    timestamp,
    kind: input.kind,
    project: { name, path },
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    source: { tool, ...(sessionID !== undefined ? { sessionID } : {}) },
    ...(summary !== undefined ? { summary } : {}),
  }
}

// ---- reading --------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** A line's JSON as a WorklogEvent, 'future-version', or null when it is not one of ours. Never throws. */
function readEvent(value: unknown): WorklogEvent | 'future-version' | null {
  if (!isRecord(value)) return null
  const v = value['schemaVersion']
  if (typeof v === 'number' && v > 1) return 'future-version'
  if (v !== 1) return null
  const { id, taskID, kind, project, source, taskTitle, summary } = value
  // Same strictness as the writer: a zoned, zoneless or rolled-over time is not an instant we can trust.
  const timestamp = validIsoUtc(value['timestamp'])
  if (typeof id !== 'string' || typeof taskID !== 'string' || taskID === '' || timestamp === null) return null
  if (typeof kind !== 'string' || !(EVENT_KINDS as readonly string[]).includes(kind)) return null
  if (!isRecord(project) || typeof project['path'] !== 'string' || project['path'] === '') return null
  if (!isRecord(source) || typeof source['tool'] !== 'string') return null
  if ((taskTitle !== undefined && typeof taskTitle !== 'string') || (summary !== undefined && typeof summary !== 'string')) return null
  const sessionID = source['sessionID']
  if (sessionID !== undefined && typeof sessionID !== 'string') return null
  return {
    schemaVersion: 1, id, taskID, timestamp, kind: kind as WorklogEvent['kind'],
    project: { name: typeof project['name'] === 'string' ? project['name'] : project['path'], path: project['path'] },
    ...(typeof taskTitle === 'string' ? { taskTitle } : {}),
    source: { tool: source['tool'], ...(typeof sessionID === 'string' ? { sessionID } : {}) },
    ...(typeof summary === 'string' ? { summary } : {}),
  }
}

function parseLine(line: string): WorklogEvent | 'future-version' | null {
  if (line.length > MAX_READ_LINE) return null
  try {
    return readEvent(JSON.parse(line))
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
}

/**
 * Tolerant reader over the log text: blank lines skipped, a final segment without `\n` that does not parse is a
 * truncated tail (reported by flag, not as a problem), malformed lines and future schema versions are reported by
 * 1-based line number. Never throws on content.
 */
export function parseLog(text: string): ParsedLog {
  const events: WorklogEvent[] = []
  const problems: LogProblem[] = []
  let truncatedTail = false
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim() === '') continue
    const parsed = parseLine(line)
    if (parsed === 'future-version') problems.push({ line: i + 1, reason: 'future-version' })
    else if (parsed) events.push(parsed)
    else if (i === lines.length - 1) truncatedTail = true
    else problems.push({ line: i + 1, reason: 'malformed' })
  }
  return { events, problems, truncatedTail }
}

/** Largest report log the readers load whole (the writer refuses to check anything bigger as well). */
export const MAX_READ_BYTES = MAX_RMW_BYTES
const MIB = 1024 * 1024

/** The report log is not safe to read into memory (too large). `code` lets callers map it to a diagnostic. */
export class LogReadRefusedError extends Error {
  readonly code: 'ERR_LOG_TOO_LARGE'
  readonly sizeBytes: number | undefined
  constructor(sizeBytes?: number) {
    super(logTooLargeReason(sizeBytes))
    this.name = 'LogReadRefusedError'
    this.code = 'ERR_LOG_TOO_LARGE'
    this.sizeBytes = sizeBytes
  }
}

/**
 * The one-line diagnostic for an oversized report log: the size with one decimal, or "over the limit" when the size
 * would round to the limit itself; the size is omitted when only the failed read told us.
 */
export function logTooLargeReason(sizeBytes?: number): string {
  const limitMiB = MAX_READ_BYTES / MIB
  const limit = `limit ${limitMiB} MiB`
  if (sizeBytes === undefined) return `report log is too large to read (${limit})`
  const shown = Math.round((sizeBytes / MIB) * 10) / 10
  return `report log is too large to read (${shown <= limitMiB ? `over the ${limitMiB} MiB limit` : `${shown.toFixed(1)} MiB; ${limit}`})`
}

/**
 * Reads and parses the log; a missing file is an empty log. A log over MAX_READ_BYTES is refused with
 * LogReadRefusedError (Node 22 throws a code-less RangeError for a 512 MiB-2 GiB utf8 read), and a RangeError from
 * the read itself maps to the same error. Other I/O errors (EACCES, EISDIR) propagate.
 */
export async function readLog(file: string): Promise<ParsedLog> {
  let text: string
  try {
    const fh = await openNoFollow(file, fsConstants.O_RDONLY)
    try {
      const size = (await fh.stat()).size
      if (size > MAX_READ_BYTES) throw new LogReadRefusedError(size)
      text = await fh.readFile('utf8')
    } finally {
      await fh.close()
    }
  } catch (err) {
    if (err instanceof RangeError && (err as NodeJS.ErrnoException).code === undefined) throw new LogReadRefusedError()
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { events: [], problems: [], truncatedTail: false }
    throw err
  }
  return parseLog(text)
}

// ---- writing --------------------------------------------------------------

/** Appends one validated event under the store lock. Throws ValidationError or LockTimeoutError without writing. */
export async function appendEvent(file: string, ev: NewEvent, opts?: LockOptions): Promise<{ written: true }> {
  const stored = toStoredEvent(ev)
  await lockedAppendLine(file, JSON.stringify(stored), opts)
  return { written: true }
}

/**
 * Validates `ev`, then, inside one lock hold, runs `check` against the log as the previous holder left it and
 * appends only if it says ok (`text` is the raw log, for checks that must look at lines the reader cannot parse).
 * `skip` writes nothing; a refusal throws TaskStateError with the check's exit code.
 */
export async function appendEventIf(
  file: string,
  ev: NewEvent,
  check: (events: WorklogEvent[], text: string) => StateCheck,
  opts?: LockOptions,
): Promise<{ written: boolean }> {
  const stored = toStoredEvent(ev)
  let refusal: TaskStateError | null = null
  const res = await lockedAppendIf(file, (text) => {
    const verdict = check(parseLog(text).events, text)
    if (verdict.ok === true) return JSON.stringify(stored)
    if (verdict.ok === false) refusal = new TaskStateError(verdict.code, verdict.message)
    return null
  }, opts)
  if (refusal) throw refusal
  return { written: res.written }
}
