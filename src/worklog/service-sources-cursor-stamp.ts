import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { addDays, dayKey, localDayBounds } from './time.js'
import { isSkippableFsError } from './sources/claude.js'

// Change stamp of the Cursor agent transcripts (`<cursorBaseDir>/projects/<dir>/agent-transcripts/`)
// that collect() reads on every day(). Same cost discipline as the Claude stamp: appending to a
// transcript changes only that file's mtime and a new one changes its directory's, so each poll
// stats the directories plus a recent set of files, and the whole history is listed only every
// STAMP_LIST_TTL_MS.

export const STAMP_LIST_TTL_MS = 60_000

async function mtimeOf(path: string, follow: boolean): Promise<number> {
  try {
    return Math.floor((await (follow ? stat(path) : lstat(path))).mtimeMs)
  } catch (err) {
    // A broken path (ELOOP, EIO...) is reported by the source diagnostics; the stamp just sees 0.
    if (isSkippableFsError(err)) return 0
    throw err
  }
}

async function namesIn(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort()
  } catch (err) {
    if (!isSkippableFsError(err)) throw err
    return []
  }
}

export interface TranscriptStamp {
  /** Newest mtime among the transcript tree's directories and recent transcripts (0 when there is none). */
  mtime(): Promise<number>
}

export function createTranscriptStamp(baseDir: string, now: () => number): TranscriptStamp {
  const root = join(baseDir, 'projects')
  let recent: { at: number; since: number; paths: string[] } | null = null

  /** Transcripts (and the folder of a `<id>/<id>.jsonl` one) modified since `since`. */
  async function listRecent(projectDirs: string[], since: number): Promise<string[]> {
    const paths: string[] = []
    for (const p of projectDirs) {
      const dir = join(root, p, 'agent-transcripts')
      for (const name of await namesIn(dir)) {
        const nested = !name.endsWith('.jsonl')
        const file = nested ? join(dir, name, `${name}.jsonl`) : join(dir, name)
        if ((await mtimeOf(file, false)) >= since) paths.push(...(nested ? [join(dir, name), file] : [file]))
      }
    }
    return paths
  }

  async function mtime(): Promise<number> {
    const since = localDayBounds(addDays(dayKey(now()), -1)).start
    const projectDirs = await namesIn(root)
    if (!recent || recent.since !== since || now() - recent.at >= STAMP_LIST_TTL_MS) {
      recent = { at: now(), since, paths: await listRecent(projectDirs, since) }
    }
    let newest = await mtimeOf(root, true)
    for (const p of projectDirs) {
      newest = Math.max(newest, await mtimeOf(join(root, p), true), await mtimeOf(join(root, p, 'agent-transcripts'), true))
    }
    for (const path of recent.paths) newest = Math.max(newest, await mtimeOf(path, true))
    return newest
  }

  return { mtime }
}
