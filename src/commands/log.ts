import type { Command } from 'commander'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { StorePathError, defaultExcludeContext, defaultStorePath } from '../worklog/deps.js'
import { HomeUnavailableError, PathEnvError } from '../paths.js'
import { LockTimeoutError, LogTooLargeError, StoreForeignOwnerError, StoreNotRegularError, StoreSymlinkError, type LockOptions } from '../worklog/store-protocol.js'
import {
  TaskStateError, ValidationError, appendEvent, appendEventIf, newTaskId, scrubText, type NewEvent,
} from '../worklog/store.js'
import {
  parseEventId, rawText, required, resolveProject, resolveTimestamp, sessionId, sourceTool, type CommonOpts, type InputIo,
} from './log-input.js'
import { runLogInit, type LogInitOpts } from './log-init.js'
import { ID_REUSED, taskCheck } from './log-task.js'

// `sessiontrace log start|report|archive`: how an agent (or a person) tells the work log
// what a task is and how it is going. It appends to the report log; the server only
// reads it. Written for callers that must never be disturbed: success is quiet (only
// `start` prints the ids it has to hand back), failures are one stderr line and a
// documented exit code, nothing throws. The log path comes from worklog/deps.ts.

export const EXIT_CODES = `
Exit codes:
  0   done (report and archive print nothing; start prints {"taskID","eventID","store"}).
      Notes on stderr (exit stays 0): the project is excluded from the work log or does not exist,
      CLAUDE_CODE_SESSION_ID was ignored as invalid, values were redacted from the text, the task already shows Done (24 h with no event),
      or the task's start line comes from a newer version / is unreadable (the entry is still written).
  1   the report log could not be written (filesystem error), is too large to check safely (over 64 MiB), is a symbolic link (refused, never followed), is not a regular file (FIFO, device, directory), is owned by another user, or an unexpected error
  2   usage or validation error (including a --timestamp more than 24 h ahead or before the task started), or the task id is unknown
  3   the task is already archived (report only; archiving twice is a quiet no-op)
  75  the report log stayed locked by another process for 5 seconds (retry)

Retries: pass the same --event-id <uuid> when repeating a call after a failure; an id already in the log is
reported as success and writes nothing (start prints the original task id); an id already used by a different
event (other kind, task, session or project) exits 2.

Privacy: titles and summaries are cleaned (control, invisible and bidi characters removed) and well-known secret
shapes (API keys, tokens, whole private key blocks, URL passwords, Authorization headers, NAME=value and "token": "value" assignments, --token <value>) are replaced by
[redacted], with a stderr note giving the count. A secret word with digits, plural or glued to another word counts
(password2, API_KEYS, secretkey, dbpassword, tokenid). A setting never hides a secret after it (max_tokens=5&api_key=... redacts the key),
and a key with no value of its own never swallows the key after it ("credentials:" then "password: Tr0ub4dorX93q" becomes "credentials: [redacted]").
A bare "name: value" (no =) is redacted only when the value looks like a secret: 8+ characters, no spaces, with a digit, a symbol or mixed case
(prose such as "Fixed token: expiry" is kept). A value of only digits is kept ("Tokens: 12,345,678") unless the name is exactly password,
passwd, pwd, passphrase, pass, secret or token (then 6+ digits are redacted). A bare "name:" starts a new key only with whitespace after the
colon, so a value such as "Password:2024" in "DB_PASSWORD=Password:2024" stays part of its value.
A value ends at whitespace, or at one of , & ; ) ] } | or a quote when a name with a secret word, a --flag or [redacted] follows the
delimiter (password=ab,tokenizer=cl100k becomes [redacted],tokenizer=cl100k).
Only these EXACT names are kept (whole name; case, camelCase, - and _ ignored, nothing before or after; a trailing digit run is ignored,
so max_tokens2 is kept; a dotted name such as max.tokens is NOT folded and is redacted): max_tokens, max_tokens_to_sample,
max_completion_tokens, max_output_tokens, max_input_tokens, input_tokens, output_tokens, prompt_tokens, completion_tokens, total_tokens,
cache_creation_input_tokens, cache_read_input_tokens, tokens_used, tokens_per_minute, tokens_per_request, token_count, token_limit,
token_limit_per_min(ute), token_budget, token_expiry, token_expires_in, token_ttl, token_type, token_refresh_enabled, token_enabled,
access_token_ttl, refresh_token_ttl, tokenizer, tokenizer_name, tokenizers, secret_scanning, secret_count, password_min_length,
password_max_length, password_policy, password_length, credentials_provider, pass_rate; and a name that is exactly pwd or pass holding
a path, boolean or percentage. Every other name with a secret word is redacted: INPUT_TOKEN, CI_JOB_TOKEN, password_timeout,
x_secret_ttl, API_KEY_NAME and SECRET_KEY_NAME (over-redaction on purpose, as are --vault-password-file ~/.vault_pass and
GOOGLE_APPLICATION_CREDENTIALS=/path). A bare "name: value" also keeps names with other trailing words (TokenTracker: Version2).
Known gaps: backslash-escaped JSON and PHP arrays ('password' => 'x') are not redacted. This is best effort, not a guarantee:
never put secrets in titles or summaries (SPEC-0028).`

export const AGENT_SETUP = `
Agent setup:
  sessiontrace log init                  prints only: the instructions an agent follows to report its work (nothing is written)
  sessiontrace log init --install-claude [--claude-md <path>]   upsert a marked block into CLAUDE.md (default: $CLAUDE_CONFIG_DIR/CLAUDE.md, else ~/.claude/CLAUDE.md; a .bak of the original is kept once)
  sessiontrace log init --install-cursor [--rules-dir <path>]   write tokentracker-worklog.mdc (alwaysApply) into ~/.cursor/rules
  sessiontrace log init --uninstall [--claude-md <path>] [--rules-dir <path>]   remove the block and/or the rule file
Install and uninstall act on only the targets you name: --uninstall with just --claude-md leaves the Cursor rule alone and
the other way round; --uninstall with neither path removes both defaults. The block sits between a start and an end marker
that must each be alone on its line; with anything but exactly one start followed by one end (unbalanced markers) the
command exits 1 and changes nothing, so fix the file by hand. Text outside the block is never altered.
The instructions tell agents never to put secrets, tokens, code, diffs, command output or customer data in a title or summary.`

/** Everything the command touches outside its arguments, so specs run it in-process against temp files. */
export interface LogIo extends InputIo {
  stdout: (s: string) => void
  stderr: (s: string) => void
  /** Test seam: shorter lock wait. */
  lock?: LockOptions
}

/**
 * A broken stdout or stderr (closed pipe) must never fail a call whose entry is already durable: Node reports the
 * EPIPE as an asynchronous 'error' event, which without a listener is an uncaught exception (exit 1).
 */
function ignoreStreamError(): void { /* intentionally empty */ }

function ignoreErrorsOf(stream: NodeJS.WriteStream): void {
  if (!stream.listeners('error').includes(ignoreStreamError)) stream.on('error', ignoreStreamError)
}

/** One stderr line that can never throw: the exit code, not the message, is the contract. */
function say(io: LogIo, text: string): void {
  try {
    io.stderr(text)
  } catch {
    // A closed stderr is as harmless as a closed stdout; the documented exit code still applies.
  }
}

export function systemIo(): LogIo {
  ignoreErrorsOf(process.stdout)
  ignoreErrorsOf(process.stderr)
  return {
    stdout: (s) => { ignoreErrorsOf(process.stdout); process.stdout.write(s) },
    stderr: (s) => { ignoreErrorsOf(process.stderr); process.stderr.write(s) },
    env: process.env,
    cwd: () => process.cwd(),
    now: () => new Date(),
    exclude: defaultExcludeContext,
  }
}

export type { CommonOpts }
export interface LogStartOpts extends CommonOpts { title?: string }
export interface LogReportOpts extends CommonOpts { taskId?: string; title?: string }
export interface LogArchiveOpts extends CommonOpts { taskId?: string }

function eventFor(kind: NewEvent['kind'], taskID: string, opts: CommonOpts, title: string | undefined, io: LogIo, notes: string[]): NewEvent {
  const id = parseEventId(opts.eventId) ?? randomUUID()
  const sid = sessionId(opts, io.env, notes)
  const summary = rawText(opts.summary, '--summary')
  const redacted = [title, summary].reduce((n, t) => n + (t === undefined ? 0 : scrubText(t).redacted), 0)
  if (redacted > 0) notes.push(`${redacted} value(s) redacted from the report text`)
  return {
    id, taskID, timestamp: resolveTimestamp(opts, io), kind, project: resolveProject(opts, io, notes),
    ...(title !== undefined ? { taskTitle: title } : {}),
    source: { tool: sourceTool(opts, io.env), ...(sid !== undefined ? { sessionID: sid } : {}) },
    ...(summary !== undefined ? { summary } : {}),
  }
}

const storePath = (opts: CommonOpts): string => opts.store ?? defaultStorePath()

/** Notes go to stderr only after the entry is durable; a broken stderr is as harmless as a broken stdout. */
function printNotes(notes: string[], io: LogIo): void {
  for (const n of notes) say(io, `sessiontrace log: note: ${n}\n`)
}

// ---- error mapping --------------------------------------------------------

/** Syscalls of the read side (the state check reads the log under the lock); every other failure is a write. */
const READ_SYSCALLS = new Set(['read', 'readFile', 'stat', 'lstat', 'fstat', 'scandir', 'readdir'])

/** Maps every failure to a documented exit code and one stderr line; nothing escapes to the calling agent. @internal exported for specs */
export function reportFailure(err: unknown, io: LogIo, store?: string): number {
  if (err instanceof ValidationError) {
    say(io, `sessiontrace log: ${err.message}\nRun "sessiontrace log --help" for usage.\n`)
    return 2
  }
  if (err instanceof TaskStateError) {
    say(io, `sessiontrace log: ${err.message}\n`)
    return err.code
  }
  if (err instanceof LogTooLargeError || err instanceof StoreSymlinkError || err instanceof StoreNotRegularError || err instanceof StoreForeignOwnerError) {
    say(io, `sessiontrace log: ${err.message}\n`)
    return 1
  }
  // An unusable HOME or an invalid TOKENTRACKER_CONFIG_DIR: an expected, fixable setup error (no default log path
  // exists), so say what to fix. `log` fails fast here instead of writing a cwd-relative file; --store or
  // TOKENTRACKER_WORKLOG_FILE always works.
  if (err instanceof StorePathError || err instanceof PathEnvError || err instanceof HomeUnavailableError) {
    say(io, `sessiontrace log: ${err.message}\n`)
    return 1
  }
  if (err instanceof LockTimeoutError) {
    say(io, `sessiontrace log: ${err.message}\n`)
    return 75
  }
  const e = err as NodeJS.ErrnoException
  const code = e.code ?? ''
  if (/^E[A-Z0-9]+$/.test(code)) {
    if (code === 'EINVAL' || code === 'EBADF') {
      say(io, `sessiontrace log: internal error (${code}); this is a bug in sessiontrace, please report it\n`)
      return 1
    }
    const where = e.syscall ? `${READ_SYSCALLS.has(e.syscall) ? 'could not read the report log' : 'could not write the report log'}: ${e.syscall}${(e.path ?? store) ? ` ${basename(e.path ?? store ?? '')}` : ''}`
      : 'could not write the report log'
    say(io, `sessiontrace log: ${where} (${code})\n`)
    return 1
  }
  say(io, `sessiontrace log: unexpected error: ${err instanceof Error ? err.message : String(err)}\n`)
  return 1
}

// ---- commands -------------------------------------------------------------

export async function runLogStart(opts: LogStartOpts, io: LogIo = systemIo()): Promise<number> {
  try {
    const title = required(opts.title, '--title')
    const notes: string[] = []
    const ev = eventFor('task.started', newTaskId(), opts, title, io, notes)
    const store = storePath(opts)
    let taskID = ev.taskID
    if (opts.eventId === undefined) {
      await appendEvent(store, ev, io.lock)
    } else {
      // A retry with the same --event-id finds its first attempt in the log: same task id, nothing written.
      await appendEventIf(store, ev, (events) => {
        const earlier = events.find((e) => e.id === ev.id)
        if (!earlier) return { ok: true }
        // Only the same start is a retry; any other event wearing this id (a constant --event-id, a copied id) is refused.
        if (earlier.kind !== 'task.started' || earlier.project.path !== ev.project.path || earlier.source.tool !== ev.source.tool
          || earlier.source.sessionID !== ev.source.sessionID) return ID_REUSED
        taskID = earlier.taskID
        return { ok: 'skip' }
      }, io.lock)
    }
    printNotes(notes, io)
    try {
      io.stdout(`${JSON.stringify({ taskID, eventID: ev.id, store })}\n`)
    } catch {
      // The entry is durable. A closed stdout (EPIPE) only costs the caller its copy of the ids, never the exit code.
    }
    return 0
  } catch (err) {
    return reportFailure(err, io, opts.store)
  }
}

async function appendChecked(kind: 'report' | 'archive', taskId: string, title: string | undefined, opts: CommonOpts, io: LogIo): Promise<number> {
  const notes: string[] = []
  const ev = eventFor(kind === 'report' ? 'task.reported' : 'task.archived', taskId, opts, title, io, notes)
  // The state check runs inside the store lock, together with the append.
  const check = taskCheck({ kind, taskId, eventId: ev.id ?? '', timestamp: ev.timestamp, explicitTimestamp: opts.timestamp !== undefined, now: io.now().getTime() }, notes)
  await appendEventIf(storePath(opts), ev, check, io.lock)
  printNotes(notes, io)
  return 0
}

export async function runLogReport(opts: LogReportOpts, io: LogIo = systemIo()): Promise<number> {
  try {
    const taskId = required(opts.taskId, '--task-id')
    required(opts.summary, '--summary')
    return await appendChecked('report', taskId, rawText(opts.title, '--title'), opts, io)
  } catch (err) {
    return reportFailure(err, io, opts.store)
  }
}

export async function runLogArchive(opts: LogArchiveOpts, io: LogIo = systemIo()): Promise<number> {
  try {
    return await appendChecked('archive', required(opts.taskId, '--task-id'), undefined, opts, io)
  } catch (err) {
    return reportFailure(err, io, opts.store)
  }
}

/** The global preAction hook reads config and may fetch exchange rates: not something a report call should depend on. */
export function skipsGlobalSetup(actionCommand: Command): boolean {
  for (let c: Command | null = actionCommand; c; c = c.parent) if (c.name() === 'log') return true
  return false
}

function finish(code: number): void {
  if (code !== 0) process.exitCode = code
}

function commonOptions(cmd: Command): Command {
  return cmd
    .option('--source <tool>', 'Reporting tool label (default: $TOKENTRACKER_LOG_SOURCE, else claude/cursor from the environment, else unknown)')
    .option('--session-id <id>', 'Agent session id (default: $CLAUDE_CODE_SESSION_ID); lets the log attach this task to that session')
    .option('--project-path <path>', 'Project directory (default: the current directory; resolved to its git root)')
    .option('--timestamp <iso>', 'Event time as an ISO 8601 instant in UTC, e.g. 2026-10-01T09:00:00Z (default: now; at most 24 h ahead, and not before the task started)')
    .option('--event-id <uuid>', 'Idempotency key: repeat a call with the same id after a failure and it is written at most once')
    .option('--store <file>', 'Report log file (default: $TOKENTRACKER_WORKLOG_FILE, else the sessiontrace config dir)')
}

export function register(program: Command): void {
  const log = program
    .command('log')
    .description('Tell the work log what you are doing: start a task, report progress, archive it when done. Reports win over derived titles in `serve`.')
    .addHelpText('after', `${AGENT_SETUP}\n${EXIT_CODES}`)
  // Usage errors are exit 2 like every other validation error of this command (set before the subcommands copy it).
  log.exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))

  commonOptions(log.command('start').description('Start a task; prints {"taskID","eventID","store"}'))
    .option('--title <text>', 'Task title (required, at most 120 characters, one line)')
    .option('--summary <text>', 'First progress line (at most 500 characters)')
    .action(async (opts: LogStartOpts) => { finish(await runLogStart(opts)) })

  commonOptions(log.command('report').description('Add a progress line to a task (exit 2 unknown task, 3 archived)'))
    .option('--task-id <id>', 'Task id printed by `log start` (required)')
    .option('--summary <text>', 'Progress line (required, at most 500 characters)')
    .option('--title <text>', 'Rename the task (at most 120 characters)')
    .action(async (opts: LogReportOpts) => { finish(await runLogReport(opts)) })

  commonOptions(log.command('archive').description('Mark a task done; archiving twice writes nothing'))
    .option('--task-id <id>', 'Task id printed by `log start` (required)')
    .option('--summary <text>', 'Closing line (at most 500 characters)')
    .action(async (opts: LogArchiveOpts) => { finish(await runLogArchive(opts)) })

  log
    .command('init')
    .description('Print the agent instructions for reporting to the work log; --install-claude / --install-cursor add them, --uninstall removes them')
    .option('--install-claude', 'Add the instructions as a marked block to CLAUDE.md (a .bak of the original is kept once)')
    .option('--claude-md <path>', 'CLAUDE.md to edit (default: $CLAUDE_CONFIG_DIR/CLAUDE.md, else ~/.claude/CLAUDE.md; must not be empty)')
    .option('--install-cursor', 'Write the always-apply rule tokentracker-worklog.mdc')
    .option('--rules-dir <path>', 'Cursor rules directory (default: ~/.cursor/rules; must not be empty)')
    .option('--uninstall', 'Remove the block and/or the rule file: only the targets you name (--claude-md, --rules-dir); with no path flag, both defaults')
    .action((opts: LogInitOpts) => { finish(runLogInit(opts, { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) })) })
}
