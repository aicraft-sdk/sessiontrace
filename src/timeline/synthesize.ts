import { readdir, lstat } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { readSessionLines, warn } from '../fs-utils.js'
import { noteListError, type ListReport } from './store.js'
import { stripAnsi } from '../format.js'
import type { ContentBlock, JournalEntry } from '../types.js'
import { MAX_FIELD_BYTES, type TimelineEvent } from './types.js'
import { projectIdFromCwd } from './normalize.js'

export function getClaudeProjectsDir(): string {
  const override = process.env['CLAUDE_CONFIG_DIR']
  if (override) return join(override, 'projects')
  return join(homedir(), '.claude', 'projects')
}

function unsanitizePath(dirName: string): string {
  return dirName.replace(/-/g, '/')
}

function truncate(s: string): string {
  if (s.length <= MAX_FIELD_BYTES) return s
  return s.slice(0, MAX_FIELD_BYTES) + '…[truncated]'
}

function clean(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = typeof value === 'string' ? value : (() => {
    try { return JSON.stringify(value) } catch { return undefined }
  })()
  if (raw === undefined) return undefined
  return truncate(stripAnsi(raw))
}

// Walk a single session JSONL transcript and emit synthesized
// TimelineEvents from its content. Each tool_use becomes a PreToolUse,
// each tool_result becomes a PostToolUse, and any user message that
// is NOT a tool_result becomes a UserPromptSubmit.
export async function synthesizeSessionFile(
  filePath: string,
  projectDir: string,
): Promise<TimelineEvent[]> {
  const events: TimelineEvent[] = []
  for await (const ev of streamSessionEvents(filePath, projectDir)) events.push(ev)
  return events
}

export type StreamOptions = {
  // Skip building the heavy toolInput/toolOutput/prompt fields (summaries only need identity, ts and hookType).
  lite?: boolean
  // ISO bounds compared as strings against each entry's timestamp; events outside are never built.
  sinceIso?: string
  untilIso?: string
  // Throw SessionReadError instead of yielding nothing when the file cannot be read completely.
  strict?: boolean
  signal?: AbortSignal
}

// One transcript, one event at a time: the single parser behind both the materializing
// synthesizeSessionFile and the streaming scanner, so event semantics cannot drift apart.
export async function* streamSessionEvents(
  filePath: string,
  projectDir: string,
  opts: StreamOptions = {},
): AsyncGenerator<TimelineEvent> {
  const lite = opts.lite === true
  // The on-disk dir name encodes the cwd with '/' replaced by '-'.
  const cwd = unsanitizePath(projectDir)
  const projectId = projectIdFromCwd(cwd)
  // tool_use id -> tool name, so a tool_result (which carries only the id) is labelled with its tool.
  const toolNames = new Map<string, string>()

  for await (const line of readSessionLines(filePath, {
    ...(opts.strict ? { strict: true } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: JournalEntry
    try {
      entry = JSON.parse(trimmed) as JournalEntry
    } catch {
      continue
    }
    const ts = typeof entry.timestamp === 'string' ? entry.timestamp : ''
    if (!ts) continue
    if (opts.sinceIso && ts < opts.sinceIso) continue
    if (opts.untilIso && ts > opts.untilIso) continue
    const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : ''
    const uuid = typeof entry.uuid === 'string' ? entry.uuid : undefined
    const parentUuid = typeof entry.parentUuid === 'string' ? entry.parentUuid : undefined
    // Prefer entry.cwd over the directory-name-derived cwd: dir-name encoding
    // replaces both `/` and `.` with `-`, so paths like /Users/foo.bar/...
    // come back wrong after unsanitizePath. The entry's cwd is verbatim.
    const entryCwd = typeof (entry as { cwd?: unknown }).cwd === 'string'
      ? (entry as { cwd: string }).cwd
      : ''
    const isSidechain = entry.isSidechain === true
    const agentId = typeof (entry as { agentId?: unknown }).agentId === 'string'
      ? (entry as unknown as { agentId: string }).agentId
      : undefined

    const baseFields = (extra: Partial<TimelineEvent>): TimelineEvent => {
      const ev: TimelineEvent = {
        ts, sessionId, projectId, cwd: entryCwd || cwd, hookType: extra.hookType!,
        ...extra,
      }
      if (uuid) ev.uuid = uuid
      if (parentUuid) ev.parentUuid = parentUuid
      if (isSidechain) ev.isSidechain = true
      if (agentId) ev.agentId = agentId
      return ev
    }

    // A compaction is where the context was replaced by a summary: shown the way the live SessionStart hook reports
    // it (source "compact"), so a transcript-only session marks it too.
    const sys = entry as { type?: unknown; subtype?: unknown }
    if (sys.type === 'system' && sys.subtype === 'compact_boundary') {
      yield baseFields({ hookType: 'SessionStart', sessionSource: 'compact' })
      continue
    }

    const message = entry.message
    if (!message || typeof message !== 'object') continue

    const content = (message as { content?: unknown }).content
    if (Array.isArray(content)) {
      const promptTexts: string[] = []
      let hasToolResult = false
      for (const block of content as ContentBlock[]) {
        if (!block || typeof block !== 'object') continue
        const blockType = (block as { type?: string }).type
        if (blockType === 'tool_use') {
          const b = block as { id?: string; name?: string; input?: unknown }
          const ev = baseFields({ hookType: 'PreToolUse' })
          if (typeof b.name === 'string') ev.toolName = b.name
          if (typeof b.id === 'string') {
            ev.toolUseId = b.id
            if (typeof b.name === 'string') toolNames.set(b.id, b.name)
          }
          const ti = lite ? undefined : clean(b.input)
          if (ti !== undefined) ev.toolInput = ti
          yield ev
        } else if (blockType === 'tool_result') {
          hasToolResult = true
          const b = block as { tool_use_id?: string; content?: unknown; is_error?: boolean }
          const ev = baseFields({ hookType: 'PostToolUse' })
          if (typeof b.tool_use_id === 'string') {
            ev.toolUseId = b.tool_use_id
            const name = toolNames.get(b.tool_use_id)
            if (name !== undefined) ev.toolName = name
          }
          if (b.is_error === true) ev.isError = true
          const to = lite ? undefined : clean(b.content)
          if (to !== undefined) ev.toolOutput = to
          yield ev
        } else if (blockType === 'text' && entry.type === 'user') {
          const text = (block as { text?: unknown }).text
          if (typeof text === 'string' && text.trim()) promptTexts.push(text)
        }
      }
      // A prompt with an image, a pasted file or IDE context arrives as a list of blocks, not a string. Claude Code's
      // own injected messages (isMeta) are not prompts.
      if (!hasToolResult && promptTexts.length > 0 && (entry as { isMeta?: unknown }).isMeta !== true) {
        const ev = baseFields({ hookType: 'UserPromptSubmit' })
        const p = lite ? undefined : clean(promptTexts.join('\n'))
        if (p !== undefined) ev.prompt = p
        yield ev
      }
    } else if (typeof content === 'string' && entry.type === 'user') {
      const ev = baseFields({ hookType: 'UserPromptSubmit' })
      const p = lite ? undefined : clean(content)
      if (p !== undefined) ev.prompt = p
      yield ev
    }
  }
}

// Walk a subagents/ subtree recursively and synthesize every JSONL
// file found. Subdirectories are entered and re-walked so nested
// subagents (a subagent that spawned its own subagent under
// subagents/<...>/subagents/) are picked up. Symlinks are refused.
async function walkSubagentsRecursive(
  dir: string,
  projectDir: string,
  all: TimelineEvent[],
  options: { since?: Date; until?: Date },
): Promise<void> {
  let entries: string[] = []
  try { entries = await readdir(dir) } catch { return }
  for (const name of entries) {
    const full = join(dir, name)
    let lst: Awaited<ReturnType<typeof lstat>>
    try { lst = await lstat(full) } catch { continue }
    if (lst.isSymbolicLink()) { warn(`timeline: refused symlink ${full}`); continue }
    if (lst.isFile() && name.endsWith('.jsonl')) {
      const events = await synthesizeSessionFile(full, projectDir)
      for (const e of events) {
        if (options.since && e.ts < options.since.toISOString()) continue
        if (options.until && e.ts > options.until.toISOString()) continue
        all.push(e)
      }
    } else if (lst.isDirectory()) {
      await walkSubagentsRecursive(full, projectDir, all, options)
    }
  }
}

export type TranscriptFile = {
  filePath: string
  projectDir: string
  size: number
  mtimeMs: number
  ino: number
  dev: number
}

function toTranscript(filePath: string, projectDir: string, st: Awaited<ReturnType<typeof lstat>>): TranscriptFile {
  return { filePath, projectDir, size: Number(st.size), mtimeMs: Number(st.mtimeMs), ino: Number(st.ino), dev: Number(st.dev) }
}

async function* listSubagents(dir: string, projectDir: string, report?: ListReport): AsyncGenerator<TranscriptFile> {
  let entries: string[] = []
  try { entries = await readdir(dir) } catch (err) { noteListError(err, dir, report); return }
  for (const name of entries) {
    const full = join(dir, name)
    let lst: Awaited<ReturnType<typeof lstat>>
    try { lst = await lstat(full) } catch (err) { noteListError(err, full, report); continue }
    if (lst.isSymbolicLink()) { warn(`timeline: refused symlink ${full}`); continue }
    if (lst.isFile() && name.endsWith('.jsonl')) yield toTranscript(full, projectDir, lst)
    else if (lst.isDirectory()) yield* listSubagents(full, projectDir, report)
  }
}

// The same walk as synthesizeClaudeTimeline (top-level transcripts first, then each session's
// subagents tree; symlinks refused) but yielding file stats instead of parsing, so a caller can
// decide per file whether it needs to be read at all.
export async function* listClaudeTranscripts(report?: ListReport): AsyncGenerator<TranscriptFile> {
  const root = getClaudeProjectsDir()
  let projectDirs: string[]
  try {
    projectDirs = await readdir(root)
  } catch (err) {
    noteListError(err, root, report)
    return
  }
  for (const projectDir of projectDirs) {
    const projectPath = join(root, projectDir)
    try {
      if (!(await lstat(projectPath)).isDirectory()) continue
    } catch (err) { noteListError(err, projectPath, report); continue }
    let files: string[]
    try { files = await readdir(projectPath) } catch (err) { noteListError(err, projectPath, report); continue }
    for (const name of files) {
      if (!name.endsWith('.jsonl')) continue
      const filePath = join(projectPath, name)
      let lst: Awaited<ReturnType<typeof lstat>>
      try { lst = await lstat(filePath) } catch (err) { noteListError(err, filePath, report); continue }
      if (lst.isSymbolicLink()) { warn(`timeline: refused symlink ${filePath}`); continue }
      if (lst.isFile()) yield toTranscript(filePath, projectDir, lst)
    }
    for (const name of files) {
      if (name.endsWith('.jsonl')) continue
      const subagentsDir = join(projectPath, name, 'subagents')
      try {
        if (!(await lstat(subagentsDir)).isDirectory()) continue
      } catch (err) { noteListError(err, subagentsDir, report); continue }
      yield* listSubagents(subagentsDir, projectDir, report)
    }
  }
}

// Synthesize TimelineEvents from every Claude session transcript on
// disk (within optional date filter). Skips symlinked files (phase-2
// safety). Tolerates malformed lines. Used by the timeline view to
// render historical sessions that pre-date `sessiontrace init-hooks`.
export async function synthesizeClaudeTimeline(
  options: { since?: Date; until?: Date } = {},
): Promise<TimelineEvent[]> {
  const root = getClaudeProjectsDir()
  let projectDirs: string[]
  try {
    projectDirs = await readdir(root)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') warn(`timeline: synthesize readdir failed for ${root}: ${code ?? 'unknown'}`)
    return []
  }
  const all: TimelineEvent[] = []
  for (const projectDir of projectDirs) {
    const projectPath = join(root, projectDir)
    try {
      const lst = await lstat(projectPath)
      if (!lst.isDirectory()) continue
    } catch {
      continue
    }
    let files: string[]
    try {
      files = await readdir(projectPath)
    } catch {
      continue
    }
    // First pass: top-level main-session JSONL files.
    for (const name of files) {
      if (!name.endsWith('.jsonl')) continue
      const filePath = join(projectPath, name)
      try {
        const lst = await lstat(filePath)
        if (lst.isSymbolicLink()) {
          warn(`timeline: refused symlink ${filePath}`)
          continue
        }
      } catch {
        continue
      }
      const events = await synthesizeSessionFile(filePath, projectDir)
      for (const e of events) {
        if (options.since && e.ts < options.since.toISOString()) continue
        if (options.until && e.ts > options.until.toISOString()) continue
        all.push(e)
      }
    }
    // Second pass: every session-id directory (either with or without
    // a corresponding top-level .jsonl) that contains a subagents/
    // subdirectory. Each subagent file is its own JSONL with
    // isSidechain=true on every entry plus an agentId field shared
    // across the file. Walks the subagents/ tree recursively so a
    // subagent that itself spawned another subagent (nested
    // subagents/<...>/subagents/<...>) is also captured.
    for (const name of files) {
      if (name.endsWith('.jsonl')) continue
      const subagentsDir = join(projectPath, name, 'subagents')
      try {
        const lst = await lstat(subagentsDir)
        if (!lst.isDirectory()) continue
      } catch { continue }
      await walkSubagentsRecursive(subagentsDir, projectDir, all, options)
    }
  }
  all.sort((a, b) => a.ts.localeCompare(b.ts))
  return all
}
