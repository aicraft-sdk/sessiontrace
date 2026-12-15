import { mkdir, appendFile, readdir, lstat } from 'fs/promises'
import { join } from 'path'
import { homeDir } from '../paths.js'
import { warn } from '../fs-utils.js'
import { readSessionLines, type ReadLinesOptions } from '../fs-utils.js'
import type { TimelineEvent } from './types.js'
import { readEnv } from '../env-names.js'

// Default storage root mirrors davila7/claude-code-templates so a user
// who switches between the Python implementation and sessiontrace's
// native one keeps reading the same history.
export function defaultTimelineDir(): string {
  return readEnv('TIMELINE_DIR')
    ?? join(homeDir('the timeline store'), '.claude', 'state', 'context-timeline', 'events')
}

function safeFileName(s: string): string {
  // Strip path separators and control bytes; keep the visible identifier.
  return s.replace(/[\/\\\x00-\x1f]/g, '_')
}

export function eventFilePath(event: Pick<TimelineEvent, 'projectId' | 'sessionId'>, root = defaultTimelineDir()): string {
  const project = event.projectId ? safeFileName(event.projectId) : 'unknown-project'
  const session = event.sessionId ? safeFileName(event.sessionId) : 'unknown-session'
  return join(root, `${project}__${session}.jsonl`)
}

export async function appendEvent(event: TimelineEvent, root = defaultTimelineDir()): Promise<void> {
  const file = eventFilePath(event, root)
  try {
    await mkdir(root, { recursive: true })
  } catch (err) {
    warn(`timeline: mkdir failed for ${root}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
    return
  }
  const line = JSON.stringify(event) + '\n'
  try {
    await appendFile(file, line, 'utf8')
  } catch (err) {
    warn(`timeline: append failed for ${file}: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`)
  }
}

export type EventFile = { filePath: string; size: number; mtimeMs: number; ino: number; dev: number }

// Told about every path a listing could not read for a reason other than "it is not there"
// (ENOENT), so the caller can treat its view as partial instead of as complete.
export type ListReport = { unreadable(path: string, code: string): void }

// Shared by every listing walk: ENOENT is "disappeared" and silent (so is ENOTDIR, which is what
// `<stray file>/subagents` answers: there is nothing there); anything else is reported (or warned
// when nobody is listening).
export function noteListError(err: unknown, path: string, report?: ListReport): void {
  const code = (err as NodeJS.ErrnoException).code ?? 'unknown'
  if (code === 'ENOENT' || code === 'ENOTDIR') return
  if (report) report.unreadable(path, code)
  else warn(`timeline: cannot read ${path}: ${code}`)
}

// The live-capture files under root, stat'ed but not read. Symlinked files are skipped
// (phase-2 hardening: don't follow links into arbitrary disk locations).
export async function* listEventFiles(root = defaultTimelineDir(), report?: ListReport): AsyncGenerator<EventFile> {
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch (err) {
    noteListError(err, root, report)
    return
  }
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue
    const file = join(root, name)
    try {
      const lst = await lstat(file)
      if (lst.isSymbolicLink()) {
        warn(`timeline: refused symlink ${file}`)
        continue
      }
      yield { filePath: file, size: Number(lst.size), mtimeMs: Number(lst.mtimeMs), ino: Number(lst.ino), dev: Number(lst.dev) }
    } catch (err) {
      noteListError(err, file, report)
    }
  }
}

// One live-capture file, one event at a time; malformed lines are skipped silently (the
// timeline view should never crash because one event was corrupted).
export async function* streamEventFile(file: string, opts: ReadLinesOptions = {}): AsyncGenerator<TimelineEvent> {
  for await (const line of readSessionLines(file, opts)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const event = JSON.parse(trimmed) as TimelineEvent
      if (event && typeof event === 'object' && typeof event.ts === 'string') yield event
    } catch {
      // malformed line
    }
  }
}

// Read all events under root, sorted by ts. Loads everything: fine for tests and small stores,
// but a long-lived capture can be GBs, so the serve routes stream via listEventFiles instead.
export async function readEvents(root = defaultTimelineDir()): Promise<TimelineEvent[]> {
  const out: TimelineEvent[] = []
  for await (const f of listEventFiles(root)) {
    for await (const event of streamEventFile(f.filePath)) out.push(event)
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts))
  return out
}
