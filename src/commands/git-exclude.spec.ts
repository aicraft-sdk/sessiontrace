import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { excludeEntry, excludeFromGit, hasExcludeLine } from './git-exclude.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'st-git-exclude-'))
  dirs.push(d)
  return d
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

function repo(): string {
  const d = tmp()
  git(d, 'init', '-q')
  return d
}
function hooksFile(root: string): string {
  mkdirSync(join(root, '.cursor'), { recursive: true })
  const p = join(root, '.cursor', 'hooks.json')
  writeFileSync(p, '{"version":1}\n')
  return p
}

describe('excludeEntry / hasExcludeLine', () => {
  it('anchors the path at the repository root, slash-separated', () => {
    expect(excludeEntry('/r', '/r/.cursor/hooks.json')).toBe('/.cursor/hooks.json')
    expect(excludeEntry('/r', '/other/hooks.json')).toBeNull()
    expect(excludeEntry('/r', '/r')).toBeNull()
  })
  it('matches whole lines only', () => {
    expect(hasExcludeLine('# x\n/.cursor/hooks.json\n', '/.cursor/hooks.json')).toBe(true)
    expect(hasExcludeLine('/.cursor/hooks.json.bak\n', '/.cursor/hooks.json')).toBe(false)
  })
})

describe('excludeFromGit', () => {
  it('adds an untracked file to .git/info/exclude once, and git then ignores it', async () => {
    const root = repo()
    const p = hooksFile(root)
    expect(git(root, 'status', '--porcelain')).toContain('.cursor/')
    const first = await excludeFromGit(p)
    expect(first.status).toBe('excluded')
    expect((await excludeFromGit(p)).status).toBe('already-excluded')
    const exclude = readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8')
    expect(exclude.split('\n').filter((l) => l === '/.cursor/hooks.json')).toHaveLength(1)
    expect(git(root, 'status', '--porcelain')).toBe('')
    // Nothing that is committed or shared changed.
    expect(git(root, 'ls-files')).toBe('')
  })

  it('marks a tracked file skip-worktree, so the local change is never staged', async () => {
    const root = repo()
    const p = hooksFile(root)
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', 'init')
    writeFileSync(p, '{"version":1,"hooks":{}}\n')
    expect((await excludeFromGit(p)).status).toBe('skip-worktree')
    git(root, 'add', '-A')
    expect(git(root, 'status', '--porcelain')).toBe('')
  })

  it('reports a folder that is not a git repository', async () => {
    const p = hooksFile(tmp())
    expect((await excludeFromGit(p)).status).toBe('not-a-repo')
  })
})
