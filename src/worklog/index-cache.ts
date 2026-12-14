import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { FileSummary } from './sources/claude.js'
import type { CursorEntry } from './sources/cursor.js'
import type { TitleKind } from './types.js'

// Persisted per-file / per-composer source index (Decision 3, derived cache:
// safe to delete). It keeps only what the passive readers already extract
// (activity minutes, cwd/workspace paths, titles); never bubble text or file
// content. Atomic tmp + rename writes, owner-only mode, tolerant loads.

export const INDEX_VERSION = 2

type SerializedSummary = Omit<FileSummary, 'cwdPoints'> & { cwdPoints: Array<[string, number[]]> }
export interface ClaudeIndexEntry { size: number; mtimeMs: number; summary: FileSummary }
export interface IndexData {
  version: typeof INDEX_VERSION
  /** Claude transcripts keyed by absolute path. */
  claude: Record<string, ClaudeIndexEntry>
  /** Cursor composers keyed by composerId. */
  cursor: Record<string, CursorEntry>
}

export function emptyIndex(): IndexData {
  return { version: INDEX_VERSION, claude: {}, cursor: {} }
}

const TITLE_KINDS = new Set<TitleKind>(['ai-title', 'composer-name', 'summary', 'report', 'first-prompt', 'fallback'])
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isNumArray = (v: unknown): v is number[] => Array.isArray(v) && v.every(isNum)
const optStr = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string'

function parseSummary(v: unknown): FileSummary | null {
  if (!isObj(v) || !Array.isArray(v['cwdPoints'])) return null
  const cwdPoints = new Map<string, number[]>()
  for (const pair of v['cwdPoints']) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !isNumArray(pair[1])) return null
    cwdPoints.set(pair[0], pair[1])
  }
  const counters = [v['skippedLongLines'], v['malformedLines'], v['unreadable'], v['broken']]
  if (!counters.every(isNum) || typeof v['isSidechain'] !== 'boolean') return null
  if (!optStr(v['sessionId']) || !optStr(v['aiTitle']) || !optStr(v['firstPrompt'])) return null
  const out: FileSummary = {
    isSidechain: v['isSidechain'], cwdPoints, skippedLongLines: v['skippedLongLines'] as number,
    malformedLines: v['malformedLines'] as number, unreadable: v['unreadable'] as number, broken: v['broken'] as number,
  }
  if (v['sessionId'] !== undefined) out.sessionId = v['sessionId'] as string
  if (v['aiTitle'] !== undefined) out.aiTitle = v['aiTitle'] as string
  if (v['firstPrompt'] !== undefined) out.firstPrompt = v['firstPrompt'] as string
  return out
}

function parseCursor(v: unknown): CursorEntry | null {
  if (!isObj(v) || !isNum(v['lastUpdatedAt']) || !isNumArray(v['points'])) return null
  if (typeof v['title'] !== 'string' || typeof v['fsPath'] !== 'string' || typeof v['parentId'] !== 'string' || typeof v['subagent'] !== 'boolean') return null
  if (!TITLE_KINDS.has(v['titleKind'] as TitleKind)) return null
  return {
    lastUpdatedAt: v['lastUpdatedAt'], points: v['points'], title: v['title'], titleKind: v['titleKind'] as TitleKind, fsPath: v['fsPath'], subagent: v['subagent'], parentId: v['parentId'],
    ...(v['trackingMissing'] === true ? { trackingMissing: true } : {}),
    ...(v['trackingAbsent'] === true ? { trackingAbsent: true } : {}),
  }
}

/**
 * Missing file: empty index, silent. Corrupt, other version or any other errno-coded read
 * failure (EACCES, EISDIR, EIO, EMFILE...): empty index plus one stderr warning, and
 * `onNote` (diagnostics) hears about all of these rebuilds. The index is only a cache; a
 * request must never fail because of it. Non-errno errors are bugs and propagate.
 */
export function loadIndex(path: string, onNote?: (note: string) => void): IndexData {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return emptyIndex()
    if (!/^E[A-Z0-9]+$/.test(code)) throw err
    console.error(`[worklog] index cache could not be read (${code}); rebuilding it`)
    onNote?.(`index cache could not be read (${code}); rebuilding it`)
    return emptyIndex()
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    console.error('[worklog] index cache is corrupt; rebuilding it')
    onNote?.('index cache is corrupt; rebuilding it')
    return emptyIndex()
  }
  if (!isObj(raw) || raw['version'] !== INDEX_VERSION || !isObj(raw['claude']) || !isObj(raw['cursor'])) {
    console.error('[worklog] index cache has another version; rebuilding it')
    onNote?.('index cache is from another version; rebuilding it')
    return emptyIndex()
  }
  const out = emptyIndex()
  for (const [file, e] of Object.entries(raw['claude'])) {
    if (!isObj(e) || !isNum(e['size']) || !isNum(e['mtimeMs'])) continue
    const summary = parseSummary(e['summary'])
    if (summary) out.claude[file] = { size: e['size'], mtimeMs: e['mtimeMs'], summary }
  }
  for (const [id, e] of Object.entries(raw['cursor'])) {
    const entry = parseCursor(e)
    if (entry) out.cursor[id] = entry
  }
  return out
}

export function saveIndex(path: string, data: IndexData): void {
  const claude: Record<string, { size: number; mtimeMs: number; summary: SerializedSummary }> = {}
  for (const [file, e] of Object.entries(data.claude)) {
    claude[file] = { size: e.size, mtimeMs: e.mtimeMs, summary: { ...e.summary, cwdPoints: [...e.summary.cwdPoints] } }
  }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ version: INDEX_VERSION, claude, cursor: data.cursor }), { mode: 0o600 })
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true }) // never leave a half-written `<path>.<pid>.tmp` behind
    throw err
  }
}
