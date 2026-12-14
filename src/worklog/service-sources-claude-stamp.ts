import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { addDays, dayKey, localDayBounds } from './time.js'
import { isSkippableFsError, listClaudeFiles, type ClaudeFileRef } from './sources/claude.js'

// Change stamp of the Claude projects directory (split out of service-sources.ts, Decision 1 size rule): the
// newest mtime among recent transcripts and the project directories, cheap enough for a 5 s status poll.

/** The stamp re-lists transcripts at most this often; in between it re-stats only the recent ones and the project dirs. */
export const CLAUDE_STAMP_LIST_TTL_MS = 60_000

/** mtime (floored) and size of a path; a broken path (ELOOP, EIO...) is reported by the source diagnostics, the stamp just sees 0. */
export async function statOf(path: string): Promise<{ mtimeMs: number; size: number }> {
  try {
    const st = await stat(path)
    return { mtimeMs: Math.floor(st.mtimeMs), size: st.size }
  } catch (err) {
    if (isSkippableFsError(err)) return { mtimeMs: 0, size: 0 }
    throw err
  }
}

/**
 * Newest mtime among recent transcripts and the project directories. Appending to a
 * transcript changes its own mtime only; a new session changes its directory's. Listing
 * every transcript on each 5 s status poll would lstat thousands of files, so the recent
 * set is refreshed every CLAUDE_STAMP_LIST_TTL_MS and re-statted (a few dozen files) in between.
 */
export function createClaudeStamp(projectsDir: string, now: () => number): () => Promise<number> {
  let stampFiles: { at: number; since: number; files: ClaudeFileRef[] } | null = null
  return async () => {
    const since = localDayBounds(addDays(dayKey(now()), -1)).start
    if (!stampFiles || stampFiles.since !== since || now() - stampFiles.at >= CLAUDE_STAMP_LIST_TTL_MS) {
      const listed = await listClaudeFiles(projectsDir, since)
      stampFiles = { at: now(), since, files: listed.found ? listed.files : [] }
    }
    let newest = (await statOf(projectsDir)).mtimeMs
    for (const f of stampFiles.files) newest = Math.max(newest, (await statOf(f.file)).mtimeMs)
    let dirs: string[] = []
    try {
      dirs = await readdir(projectsDir)
    } catch (err) {
      if (!isSkippableFsError(err)) throw err
    }
    for (const d of dirs) newest = Math.max(newest, (await statOf(join(projectsDir, d))).mtimeMs)
    return newest
  }
}
