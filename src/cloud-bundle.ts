import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { redactKeyBlocks, redactSecrets } from './worklog/scrub-secrets.js'
import {
  BUNDLE_PREFIX, CLOUD_ORIGIN, bundleFileName, parseBundleFileName, recordCloudSession,
} from './cloud-sessions.js'

// Export (inside a cloud VM) and import (on your machine) of one Claude Code session as a plain JSONL file.

export type ExportOptions = { projectsDir: string; outDir: string; cwd: string; session?: string; redact: boolean }
export type ExportResult = { file: string; meta: string; sessionId: string; lines: number; redacted: number }

/** Claude Code names a project folder after its working directory: non-alphanumerics become dashes. */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

function findTranscript(projectsDir: string, cwd: string, session?: string): { projectDir: string; sessionId: string; path: string } {
  if (!existsSync(projectsDir)) throw new Error(`No Claude Code sessions found in ${projectsDir}`)
  const dirs = session ? readdirSync(projectsDir) : [projectDirName(cwd)]
  let best: { projectDir: string; sessionId: string; path: string; mtime: number } | null = null
  for (const projectDir of dirs) {
    const dir = join(projectsDir, projectDir)
    let names: string[]
    try { names = readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const sessionId = name.slice(0, -'.jsonl'.length)
      if (session && sessionId !== session) continue
      const path = join(dir, name)
      const st = lstatSync(path)
      if (!st.isFile()) continue
      if (!best || st.mtimeMs > best.mtime) best = { projectDir, sessionId, path, mtime: st.mtimeMs }
    }
  }
  if (!best) throw new Error(session ? `No transcript for session ${session} under ${projectsDir}` : `No transcript for ${cwd} under ${projectsDir}; pass --session <id>`)
  return best
}

/** Redact secret-looking values inside every JSON string of a transcript line. The JSON stays valid. */
function scrubValue(v: unknown, count: { n: number }): unknown {
  if (typeof v === 'string') {
    const hit = (): string => { count.n++; return '[redacted]' }
    return redactSecrets(redactKeyBlocks(v, hit), hit)
  }
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, count))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = scrubValue(x, count)
    return out
  }
  return v
}

export function exportCloudSession(opts: ExportOptions): ExportResult {
  const found = findTranscript(opts.projectsDir, opts.cwd, opts.session)
  const count = { n: 0 }
  const lines: string[] = []
  for (const line of readFileSync(found.path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    if (!opts.redact) { lines.push(line); continue }
    try { lines.push(JSON.stringify(scrubValue(JSON.parse(line), count))) } catch { /* a torn last line: drop it */ }
  }
  mkdirSync(opts.outDir, { recursive: true })
  const file = join(opts.outDir, bundleFileName(found.projectDir, found.sessionId))
  writeFileSync(file, lines.join('\n') + '\n')
  const meta = file.replace(/\.jsonl$/, '.meta.json')
  writeFileSync(meta, JSON.stringify({
    origin: CLOUD_ORIGIN, sessionId: found.sessionId, projectDir: found.projectDir,
    exportedAt: new Date().toISOString(), redacted: opts.redact ? count.n : null, lines: lines.length,
  }, null, 2) + '\n')
  return { file, meta, sessionId: found.sessionId, lines: lines.length, redacted: count.n }
}

export type ImportOutcome = { file: string; sessionId?: string; status: 'imported' | 'unchanged' | 'skipped'; reason?: string }

function bundleFiles(input: string): string[] {
  const st = lstatSync(input)
  if (st.isSymbolicLink()) return []
  if (st.isFile()) return [input]
  if (!st.isDirectory()) return []
  return readdirSync(input).filter((n) => n.startsWith(BUNDLE_PREFIX) && n.endsWith('.jsonl')).map((n) => join(input, n))
}

export function importCloudSessions(inputs: string[], projectsDir: string): ImportOutcome[] {
  const out: ImportOutcome[] = []
  for (const input of inputs) {
    let files: string[]
    try { files = bundleFiles(resolve(input)) } catch { out.push({ file: input, status: 'skipped', reason: 'not found' }); continue }
    if (files.length === 0) out.push({ file: input, status: 'skipped', reason: `no ${BUNDLE_PREFIX}*.jsonl files` })
    for (const file of files) {
      const parsed = parseBundleFileName(basename(file))
      if (!parsed) { out.push({ file, status: 'skipped', reason: `name must be ${BUNDLE_PREFIX}<project>__<session-id>.jsonl` }); continue }
      const text = readFileSync(file, 'utf8')
      const first = text.split('\n').find((l) => l.trim())
      try { if (!first) throw new Error('empty'); JSON.parse(first) } catch { out.push({ file, sessionId: parsed.sessionId, status: 'skipped', reason: 'not a JSONL transcript' }); continue }
      const destDir = join(projectsDir, parsed.projectDir)
      const dest = join(destDir, `${parsed.sessionId}.jsonl`)
      if (existsSync(dest) && statSync(dest).size === Buffer.byteLength(text)) {
        out.push({ file, sessionId: parsed.sessionId, status: 'unchanged' }); continue
      }
      mkdirSync(destDir, { recursive: true })
      copyFileSync(file, dest)
      let exportedAt: string | undefined
      try { exportedAt = (JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')) as { exportedAt?: string }).exportedAt } catch { /* no meta */ }
      recordCloudSession(parsed.sessionId, { origin: CLOUD_ORIGIN, importedAt: new Date().toISOString(), ...(exportedAt ? { exportedAt } : {}) })
      out.push({ file, sessionId: parsed.sessionId, status: 'imported' })
    }
  }
  return out
}
