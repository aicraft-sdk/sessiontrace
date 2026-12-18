// Opt-in agent instructions for the work log (SPEC-0028): the text an agent (Claude Code, Cursor) follows to
// report what it is doing, and the pure text helpers that put it into a user's CLAUDE.md or a Cursor rule.
// No file or env access here; `sessiontrace log init` does the I/O.

export const BLOCK_START = '<!-- sessiontrace-worklog:start -->'
export const BLOCK_END = '<!-- sessiontrace-worklog:end -->'
export const CURSOR_RULE_NAME = 'sessiontrace-worklog.mdc'

// Written by releases before the rename. Still recognised, so install upgrades such a block in place
// and uninstall removes it; nothing writes these names any more.
export const LEGACY_BLOCK_START = '<!-- tokentracker-worklog:start -->'
export const LEGACY_BLOCK_END = '<!-- tokentracker-worklog:end -->'
export const LEGACY_CURSOR_RULE_NAME = 'tokentracker-worklog.mdc'
const LEGACY_JOINED_HINT = '<!-- tokentracker-worklog:joined-line -->'

export const INSTRUCTION_TEXT = `## Work log (sessiontrace)

Tell the work log what you are doing, so the user's Work Log view shows real task titles and outcomes.

- When you begin a distinct task, run: sessiontrace log start --title '<short task title>'
  It prints JSON with a taskID. Keep that id for the rest of the task.
- At meaningful milestones, and before you end your turn, run:
  sessiontrace log report --task-id <id> --summary '<one sentence>'
- When the task is finished, run: sessiontrace log archive --task-id <id>

Write each summary as one plain sentence about the outcome (what changed or what was decided).
Quote titles and summaries with single quotes, and never put a single quote, a backtick or $( in one (the shell would run it).
Never include secrets, tokens, credentials, passwords, code, diffs, command output, file contents or customer data
in a title or summary. Reporting is best effort: if a sessiontrace log command fails, carry on with the task.`

/** The markers do not form exactly one START followed by one END: the file is left for the user to fix. */
export class MarkerError extends Error {
  constructor() {
    super('unbalanced markers; fix by hand')
    this.name = 'MarkerError'
  }
}

/** Recorded inside the block when install had to add a line break after a last line that had none, so uninstall can take it back. */
const JOINED_HINT = '<!-- sessiontrace-worklog:joined-line -->'

interface Found {
  /** Offset of the START marker line. */
  start: number
  /** Offset just after the END marker text (before its line break). */
  end: number
  /** The text between the markers starts with the joined-line hint. */
  joined: boolean
}

/** Only a marker alone on its line counts (a trailing CR of a CRLF file is allowed); prose that quotes one is not a marker. */
function findBlock(text: string): Found | null {
  const starts: number[] = []
  const ends: number[] = []
  const startLens: number[] = []
  let at = 0
  while (at <= text.length) {
    const nl = text.indexOf('\n', at)
    const lineEnd = nl === -1 ? text.length : nl
    const line = text.slice(at, lineEnd).replace(/\r$/, '')
    if (line === BLOCK_START || line === LEGACY_BLOCK_START) { starts.push(at); startLens.push(line.length) }
    else if (line === BLOCK_END || line === LEGACY_BLOCK_END) ends.push(at + line.length)
    if (nl === -1) break
    at = nl + 1
  }
  if (starts.length === 0 && ends.length === 0) return null
  const start = starts[0]
  const end = ends[0]
  if (starts.length !== 1 || ends.length !== 1 || start === undefined || end === undefined || start >= end) throw new MarkerError()
  const body = text.slice(start + (startLens[0] ?? BLOCK_START.length)).replace(/^\r?\n/, '')
  return { start, end, joined: body.startsWith(JOINED_HINT) || body.startsWith(LEGACY_JOINED_HINT) }
}

const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n')

function blockOf(eol: string, joined: boolean): string {
  const body = INSTRUCTION_TEXT.split('\n').join(eol)
  return `${BLOCK_START}${eol}${joined ? `${JOINED_HINT}${eol}` : ''}${body}${eol}${BLOCK_END}`
}

/**
 * Replace-or-append the marked block. Text outside the block is never changed, except that a last line with no
 * line break gets one (recorded in the block, so remove undoes it). Idempotent. Throws MarkerError on unbalanced markers.
 */
export function upsertMarkedBlock(fileText: string): string {
  const eol = eolOf(fileText)
  const found = findBlock(fileText)
  if (found) return fileText.slice(0, found.start) + blockOf(eol, found.joined) + fileText.slice(found.end)
  if (fileText === '') return `${blockOf(eol, false)}${eol}`
  if (fileText.endsWith('\n')) return `${fileText}${blockOf(eol, false)}${eol}`
  return `${fileText}${eol}${blockOf(eol, true)}${eol}`
}

/** Remove the block with the line break that ends it (and the one install added before it, when recorded). Throws MarkerError on unbalanced markers. */
export function removeMarkedBlock(fileText: string): string {
  const found = findBlock(fileText)
  if (!found) return fileText
  let start = found.start
  if (found.joined) start -= fileText.slice(0, start).endsWith('\r\n') ? 2 : 1
  let end = found.end
  if (fileText.startsWith('\r\n', end)) end += 2
  else if (fileText.startsWith('\n', end)) end += 1
  return fileText.slice(0, start) + fileText.slice(end)
}

/** The Cursor rule file: front matter with alwaysApply so every chat sees it. */
export function cursorRuleText(): string {
  return `---\ndescription: Report work to the sessiontrace work log\nalwaysApply: true\n---\n\n${INSTRUCTION_TEXT}\n`
}
