import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Generates throwaway Claude transcripts for specs that need exact activity
// minutes (overlaps, DST days, long histories). Everything lives under a fresh
// temp dir that the caller removes.

/** A fresh `CLAUDE_CONFIG_DIR` with an empty `projects/` directory; `made` collects it for cleanup. */
export function newClaudeDir(made: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-wl-gen-'))
  made.push(dir)
  mkdirSync(join(dir, 'projects'), { recursive: true })
  return dir
}

/** One transcript for `cwd` with a user line at each epoch-ms point (the minute is what counts). */
export function writeTranscript(claudeDir: string, cwd: string, sessionId: string, points: number[], opts: { malformed?: number } = {}): void {
  const proj = join(claudeDir, 'projects', cwd.replace(/\//g, '-'))
  mkdirSync(proj, { recursive: true })
  const lines = points.map((p) => JSON.stringify({
    type: 'user', timestamp: new Date(p).toISOString(), cwd, sessionId, message: { role: 'user', content: `work ${sessionId}` },
  }))
  for (let i = 0; i < (opts.malformed ?? 0); i++) lines.push('{"broken":')
  const file = join(proj, `${sessionId}.jsonl`)
  writeFileSync(file, lines.join('\n') + '\n')
  // The source skips files last modified before the window: a transcript's mtime is its last write.
  const last = new Date(Math.max(...points, 0))
  utimesSync(file, last, last)
}

/** Local epoch ms for a date (`YYYY-MM-DD`) at hour/minute in the process time zone. */
export function at(date: string, h: number, m = 0): number {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(y, mo - 1, d, h, m).getTime()
}
