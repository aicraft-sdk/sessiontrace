import type { ProjectRef, SourceSession } from '../types.js'
import { listComposerHeaders, NO_WORKSPACE_REF, readCursorEntries, UNTITLED, type CursorEntry } from './cursor.js'

// Cursor entries -> source sessions (split out of cursor.ts, Decision 1 size rule): subagent merging, workspace
// inheritance, exclusion, and the whole-pipeline helper used by tests and scratch timing.

export interface CursorSessionsResult { sessions: SourceSession[]; excluded: number; excludedKeys: string[] }

/**
 * Entries -> source sessions. A subagent composer adds its points to its root parent
 * (resolved transitively, so nested subagents keep theirs) when that parent is among
 * `entries`; else it stands alone and never sets a title. `known` is the persisted index:
 * it lets a chain pass through, and an orphan inherit the workspace of, composers that
 * are outside the window. A parent cycle breaks into standalone sessions.
 */
export function toCursorSessions(
  entries: Map<string, CursorEntry>,
  resolve: (path: string) => ProjectRef,
  isExcluded: (path: string) => boolean,
  window?: { start: number; end: number },
  known?: Record<string, CursorEntry>,
): CursorSessionsResult {
  const lookup = (id: string): CursorEntry | undefined => entries.get(id) ?? known?.[id]
  const chain = (id: string): { target: string; fsPath: string } => {
    const seen = new Set([id])
    let target = id
    let cur = id
    let fsPath = entries.get(id)?.fsPath ?? ''
    for (;;) {
      const e = lookup(cur)
      if (!e?.subagent || !e.parentId) break
      const parent = lookup(e.parentId)
      if (!parent) break
      if (seen.has(e.parentId)) return { target: id, fsPath: entries.get(id)?.fsPath ?? '' }
      seen.add(e.parentId)
      cur = e.parentId
      if (!fsPath) fsPath = parent.fsPath
      if (entries.has(cur)) target = cur
    }
    return { target, fsPath }
  }
  const extra = new Map<string, number[]>()
  const merged = new Set<string>()
  const paths = new Map<string, string>()
  for (const [id, e] of entries) {
    const { target, fsPath } = chain(id)
    paths.set(id, fsPath)
    if (e.subagent && target !== id) {
      extra.set(target, [...(extra.get(target) ?? []), ...e.points])
      merged.add(id)
    }
  }
  const sessions: SourceSession[] = []
  const excluded = new Set<string>()
  for (const [id, e] of entries) {
    if (merged.has(id)) continue
    const points = [...new Set([...e.points, ...(extra.get(id) ?? [])])].sort((a, b) => a - b)
    const fsPath = paths.get(id) ?? e.fsPath
    const project = fsPath ? resolve(fsPath) : NO_WORKSPACE_REF
    if (fsPath && (isExcluded(fsPath) || isExcluded(project.path))) {
      if (!window || points.some((p) => p >= window.start && p < window.end)) excluded.add(project.key)
      continue
    }
    const standaloneSub = e.subagent
    sessions.push({
      source: 'cursor', sessionId: id, project,
      title: standaloneSub ? UNTITLED : e.title, titleKind: standaloneSub ? 'fallback' : e.titleKind, points,
    })
  }
  return { sessions, excluded: excluded.size, excludedKeys: [...excluded] }
}

export interface ReadCursorOptions {
  stateDb: string
  trackingDb: string
  sinceMs: number
  resolve: (path: string) => ProjectRef
  isExcluded: (path: string) => boolean
}

export interface CursorReadResult extends CursorSessionsResult { found: boolean; reason?: string; notes: string[] }

/** Whole pipeline without an index (tests, scratch timing): headers -> bubbles -> sessions. */
export async function readCursorComposers(opts: ReadCursorOptions): Promise<CursorReadResult> {
  const list = await listComposerHeaders(opts.stateDb, opts.sinceMs)
  if (!list.found) return { found: false, reason: list.reason, sessions: [], excluded: 0, excludedKeys: [], notes: [] }
  const read = await readCursorEntries({ stateDb: opts.stateDb, trackingDb: opts.trackingDb, headers: list.headers })
  if (!read.found) return { found: false, reason: read.reason, sessions: [], excluded: 0, excludedKeys: [], notes: list.notes }
  return { found: true, ...toCursorSessions(read.entries, opts.resolve, opts.isExcluded), notes: [...list.notes, ...read.notes] }
}
