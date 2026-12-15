// Keep a hooks file that init-hooks wrote into a checkout out of git, without touching anything that is committed:
// an untracked file gets a line in the clone's own `.git/info/exclude` (never shared), a tracked one is marked
// skip-worktree so the local change is not staged or committed. Used for Cursor cloud agents, whose setup writes the
// project `.cursor/hooks.json` in the VM's checkout: nobody who clones the repository gets the hooks.
import { execFileSync } from 'child_process'
import { appendFile, mkdir, readFile } from 'fs/promises'
import { dirname, relative, resolve, sep } from 'path'

export type GitExcludeResult =
  | { status: 'excluded' | 'already-excluded'; excludeFile: string; entry: string }
  | { status: 'skip-worktree'; entry: string }
  | { status: 'not-a-repo' }
  | { status: 'outside-repo' }

type Git = (args: string[], cwd: string) => string

const runGit: Git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** `/path/from/repo/root`, slash-separated, anchored so it matches only this file. */
export function excludeEntry(repoRoot: string, filePath: string): string | null {
  const rel = relative(repoRoot, filePath)
  if (!rel || rel.startsWith('..') || resolve(repoRoot, rel) !== resolve(filePath)) return null
  return '/' + rel.split(sep).join('/')
}

export function hasExcludeLine(content: string, entry: string): boolean {
  return content.split(/\r?\n/).some((line) => line.trim() === entry)
}

export async function excludeFromGit(filePath: string, git: Git = runGit): Promise<GitExcludeResult> {
  const abs = resolve(filePath)
  const dir = dirname(abs)
  let root: string
  try {
    root = git(['rev-parse', '--show-toplevel'], dir)
  } catch {
    return { status: 'not-a-repo' }
  }
  const entry = excludeEntry(root, abs)
  if (!entry) return { status: 'outside-repo' }
  const rel = entry.slice(1)
  let tracked = true
  try { git(['ls-files', '--error-unmatch', '--', rel], root) } catch { tracked = false }
  if (tracked) {
    git(['update-index', '--skip-worktree', '--', rel], root)
    return { status: 'skip-worktree', entry }
  }
  // --git-path resolves worktrees and a custom GIT_DIR; the answer is relative to `root` unless absolute.
  const excludeFile = resolve(root, git(['rev-parse', '--git-path', 'info/exclude'], root))
  let content = ''
  try { content = await readFile(excludeFile, 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (hasExcludeLine(content, entry)) return { status: 'already-excluded', excludeFile, entry }
  await mkdir(dirname(excludeFile), { recursive: true })
  const lead = content.length > 0 && !content.endsWith('\n') ? '\n' : ''
  await appendFile(excludeFile, `${lead}# added by sessiontrace init-hooks --git-exclude\n${entry}\n`, 'utf8')
  return { status: 'excluded', excludeFile, entry }
}

export function describeGitExclude(result: GitExcludeResult, path: string): string {
  switch (result.status) {
    case 'excluded': return `added ${result.entry} to ${result.excludeFile}, so git ignores it in this clone only`
    case 'already-excluded': return `${result.entry} is already in ${result.excludeFile}`
    case 'skip-worktree': return `${result.entry} is tracked; marked it skip-worktree so this clone's change is never staged`
    case 'not-a-repo': return `${path} is not inside a git repository; nothing to exclude`
    case 'outside-repo': return `${path} is outside the repository; nothing to exclude`
  }
}
