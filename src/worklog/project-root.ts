import { statSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve, isAbsolute, posix } from 'node:path'
import type { ProjectRef } from './types.js'
import { canReadProjectFolders } from '../project-folders.js'

// Project identity (Decision 9): the git top-level of a path; worktrees fold
// into their main repository. The fs access is behind an injected Probe so
// the logic stays pure and testable.

export interface Probe {
  stat(p: string): 'dir' | 'file' | null
  readFile(p: string): string | null
}

// The real file system, but only while project folders may be read (project-folders.ts). When they may not, every
// probe answers "not there": a project is then the folder the session ran in, and nothing inside it is opened.
export const defaultProbe: Probe = {
  stat(p) {
    if (!canReadProjectFolders()) return null
    try {
      const s = statSync(p)
      return s.isDirectory() ? 'dir' : 'file'
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') return null
      throw err
    }
  },
  readFile(p) {
    if (!canReadProjectFolders()) return null
    try {
      return readFileSync(p, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EISDIR') return null
      throw err
    }
  },
}

const WORKTREE_MARKER = '/.git/worktrees/'
const defaultCache = new Map<string, ProjectRef>()

/**
 * Collapses `//`, `.` and `..` segments and trailing slashes of an absolute path
 * so one directory always yields one key and one exclusion verdict. Other
 * shapes (relative, non-POSIX) are only stripped of trailing slashes.
 */
export function normalizePath(p: string): string {
  const n = p.startsWith('/') ? posix.normalize(p) : p
  return n.length > 1 ? n.replace(/\/+$/, '') || '/' : n
}

/** The identity of a path taken as its own project root (also the fallback when probing fails). */
export function refFor(root: string): ProjectRef {
  const path = normalizePath(root)
  return { key: path, name: basename(path) || path, path }
}

/** Main repo path when `gitFile` is a worktree pointer (`gitdir: <main>/.git/worktrees/<x>`). */
function worktreeMain(gitFile: string, dir: string): string | null {
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(gitFile)
  if (!m || !m[1]) return null
  const target = isAbsolute(m[1]) ? m[1] : resolve(dir, m[1])
  const idx = target.indexOf(WORKTREE_MARKER)
  return idx > 0 ? target.slice(0, idx) : null
}

function walk(path: string, probe: Probe): ProjectRef {
  let cur = path
  for (;;) {
    const kind = probe.stat(`${cur}/.git`)
    if (kind === 'dir') return refFor(cur)
    if (kind === 'file') {
      const text = probe.readFile(`${cur}/.git`)
      const main = text ? worktreeMain(text, cur) : null
      return refFor(main ?? cur)
    }
    const parent = dirname(cur)
    if (parent === cur) return refFor(path)
    cur = parent
  }
}

export function resolveProjectRoot(path: string, probe: Probe = defaultProbe): ProjectRef {
  const clean = normalizePath(path)
  if (probe !== defaultProbe) return walk(clean, probe)
  if (!canReadProjectFolders()) return refFor(clean)
  const hit = defaultCache.get(clean)
  if (hit) return hit
  const ref = walk(clean, probe)
  defaultCache.set(clean, ref)
  return ref
}

export interface ExcludeContext { home: string; tmpDirs: string[]; recapCwd: string; extra: string[] }

/** The project-exclusion rules (temp dirs, agent config dirs, the recap scratch dir, configured paths) for a set of deps. */
export function excludeContextOf(deps: { home: string; tmpDirs: string[]; recapCwd: string; excludePaths: string[] }): ExcludeContext {
  return { home: deps.home, tmpDirs: deps.tmpDirs, recapCwd: deps.recapCwd, extra: deps.excludePaths }
}

// /tmp and /var/folders are aliases of /private/tmp and /private/var/folders on
// macOS, whose volume is case-insensitive: fold them (and only them) to one
// canonical lowercase spelling. Everywhere else path case stays significant.
const SYSTEM_TMP_RE = /^\/(?:private\/)?(tmp|var\/folders)(?=\/|$)/i

function canonical(p: string): string {
  const n = normalizePath(p)
  const m = SYSTEM_TMP_RE.exec(n)
  return m ? `/private/${m[1]!.toLowerCase()}${n.slice(m[0].length)}` : n
}

function under(p: string, dir: string): boolean {
  if (!dir) return false
  const d = canonical(dir)
  return p === d || p.startsWith(d === '/' ? '/' : `${d}/`)
}

export function isExcludedPath(path: string, ctx: ExcludeContext): boolean {
  const agentDirs = [`${ctx.home}/.claude`, `${ctx.home}/.cursor`, `${ctx.home}/.codex`]
  const p = canonical(path)
  return [...ctx.tmpDirs, ...agentDirs, ctx.recapCwd, ...ctx.extra].some((d) => under(p, d))
}

/** Same basename twice becomes `<parent>/<basename>`. Order is preserved. */
export function disambiguateNames(refs: ProjectRef[]): ProjectRef[] {
  const counts = new Map<string, number>()
  for (const r of refs) counts.set(r.name, (counts.get(r.name) ?? 0) + 1)
  return refs.map((r) => {
    if ((counts.get(r.name) ?? 0) < 2) return r
    return { ...r, name: `${basename(dirname(r.path))}/${basename(r.path)}` }
  })
}
