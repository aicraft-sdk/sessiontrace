import { describe, it, expect } from 'vitest'
import { resolveProjectRoot, isExcludedPath, disambiguateNames, refFor, type Probe } from './project-root.js'

function fakeProbe(entries: Record<string, 'dir' | string>): Probe {
  return {
    stat: (p) => {
      const v = entries[p]
      if (v === undefined) return null
      return v === 'dir' ? 'dir' : 'file'
    },
    readFile: (p) => {
      const v = entries[p]
      return v === undefined || v === 'dir' ? null : v
    },
  }
}

describe('resolveProjectRoot', () => {
  it('subdir maps to repo root', () => {
    const probe = fakeProbe({ '/r/ai-craft/.git': 'dir' })
    expect(resolveProjectRoot('/r/ai-craft/packages/x', probe)).toEqual({
      key: '/r/ai-craft', name: 'ai-craft', path: '/r/ai-craft',
    })
  })

  it('worktree .git file maps to main repo', () => {
    const probe = fakeProbe({
      '/r/ai-craft/.claude/worktrees/wf-x/.git': 'gitdir: /r/ai-craft/.git/worktrees/wf-x\n',
      '/r/ai-craft/.git': 'dir',
    })
    expect(resolveProjectRoot('/r/ai-craft/.claude/worktrees/wf-x/src', probe).key).toBe('/r/ai-craft')
  })

  it('no .git returns the path itself', () => {
    const probe = fakeProbe({})
    expect(resolveProjectRoot('/nowhere/thing', probe)).toEqual({
      key: '/nowhere/thing', name: 'thing', path: '/nowhere/thing',
    })
  })

  it('a .git file that is not a worktree pointer keeps its own directory', () => {
    const probe = fakeProbe({ '/r/sub/.git': 'gitdir: /r/main/.git/modules/sub' })
    expect(resolveProjectRoot('/r/sub', probe).key).toBe('/r/sub')
  })
})

describe('isExcludedPath', () => {
  const ctx = {
    home: '/Users/u',
    tmpDirs: ['/var/folders/x/T', '/private/var/folders/x/T', '/tmp', '/private/tmp'],
    recapCwd: '/Users/u/.cache/tokentracker/worklog-recap-cwd',
    extra: ['/Users/u/secret'],
  }
  it('/private/tmp/claude-502/x excluded', () => {
    expect(isExcludedPath('/private/tmp/claude-502/x', ctx)).toBe(true)
    expect(isExcludedPath('/var/folders/x/T/abc', ctx)).toBe(true)
  })
  it('~/.cursor/x and ~/.claude/x excluded', () => {
    expect(isExcludedPath('/Users/u/.cursor/x', ctx)).toBe(true)
    expect(isExcludedPath('/Users/u/.claude/x', ctx)).toBe(true)
    expect(isExcludedPath('/Users/u/.codex', ctx)).toBe(true)
  })
  it('recap cwd excluded', () => {
    expect(isExcludedPath(ctx.recapCwd, ctx)).toBe(true)
  })
  it('config excludePaths prefix excluded', () => {
    expect(isExcludedPath('/Users/u/secret/app', ctx)).toBe(true)
  })
  it('near-miss names are not excluded', () => {
    expect(isExcludedPath('/Users/u/.claudette/x', ctx)).toBe(false)
    expect(isExcludedPath('/Users/u/secrets', ctx)).toBe(false)
    expect(isExcludedPath('/tmpfoo/x', ctx)).toBe(false)
    expect(isExcludedPath('/Users/u/work/proj', ctx)).toBe(false)
  })
  it('empty tmpDirs excludes nothing under tmp', () => {
    expect(isExcludedPath('/private/tmp/x', { ...ctx, tmpDirs: [] })).toBe(false)
  })
})

describe('path normalization (REM-FIX 3)', () => {
  it('trailing slashes, double slashes, dot segments and .. collapse to one project key', () => {
    const probe = fakeProbe({ '/r/app/.git': 'dir' })
    for (const p of ['/r/app/pkg/', '/r//app//pkg', '/r/app/./pkg', '/r/app/x/../pkg', '/r/app/pkg///']) {
      expect(resolveProjectRoot(p, probe).key, p).toBe('/r/app')
    }
    expect(resolveProjectRoot('/r/other//deep/../thing/', fakeProbe({})).key).toBe('/r/other/thing')
  })

  it('refFor normalizes, and a bare slash stays a slash', () => {
    expect(refFor('/r/a//b/../c/').key).toBe('/r/a/c')
    expect(refFor('/').key).toBe('/')
  })

  it('the probe only ever sees normalized paths', () => {
    const seen: string[] = []
    const probe: Probe = { stat: (p) => { seen.push(p); return null }, readFile: () => null }
    resolveProjectRoot('/r//a/../b/', probe)
    expect(seen[0]).toBe('/r/b/.git')
  })
})

describe('isExcludedPath normalization (REM-FIX 3)', () => {
  const ctx = {
    home: '/Users/u',
    tmpDirs: ['/var/folders/x/T', '/private/var/folders/x/T', '/tmp', '/private/tmp'],
    recapCwd: '/Users/u/.cache/tokentracker/worklog-recap-cwd',
    extra: [],
  }
  it('double slashes and dot segments cannot dodge or fake an exclusion', () => {
    expect(isExcludedPath('/tmp//x/../y/', ctx)).toBe(true)
    expect(isExcludedPath('/Users/u/work/../.claude/x', ctx)).toBe(true)
    expect(isExcludedPath('/tmp/../Users/u/work', ctx)).toBe(false)
    expect(isExcludedPath('/Users/u/.claude/../work', ctx)).toBe(false)
  })
  it('/tmp, /private/tmp and /var/folders aliases and letter case are treated alike', () => {
    for (const p of ['/TMP/x', '/private/TMP/x', '/Private/Tmp/x', '/private/tmp//x', '/var/folders/x/T/a', '/VAR/Folders/x/T/a', '/private/var/folders/x/T/a']) {
      expect(isExcludedPath(p, ctx), p).toBe(true)
    }
    expect(isExcludedPath('/var/folders/x/T/a', { ...ctx, tmpDirs: ['/private/var/folders'] })).toBe(true)
  })
  it('near-misses of the system temp dirs stay included', () => {
    for (const p of ['/tmpfoo/x', '/private/tmpfoo', '/var/folderstuff/x', '/var/lib/x', '/Users/u/tmp/x']) {
      expect(isExcludedPath(p, ctx), p).toBe(false)
    }
  })
  it('case is still significant outside the system temp dirs', () => {
    expect(isExcludedPath('/Users/u/.Claude/x', ctx)).toBe(false)
  })
})

describe('disambiguateNames', () => {
  it('same basename disambiguated as a/web and b/web', () => {
    const refs = [
      { key: '/p/a/web', name: 'web', path: '/p/a/web' },
      { key: '/p/b/web', name: 'web', path: '/p/b/web' },
      { key: '/p/c/api', name: 'api', path: '/p/c/api' },
    ]
    expect(disambiguateNames(refs).map((r) => r.name)).toEqual(['a/web', 'b/web', 'api'])
  })
})
