import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePathListEnv, resetIgnoredWarningsForTest, resolveCraftflowRoots } from './roots.js'

let base: string
const dirs: string[] = []

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'tt-cfm-roots-')))
  for (const d of ['one', 'two', 'proj-a', 'proj-b', 'plain']) mkdirSync(join(base, d), { recursive: true })
  for (const d of ['proj-a', 'proj-b']) mkdirSync(join(base, d, '.craftflow', 'state', 'workflows'), { recursive: true })
  dirs.push(base)
})
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

beforeEach(() => resetIgnoredWarningsForTest())

const never = (): Promise<string[]> => Promise.reject(new Error('discovery must not run'))
const p = (...s: string[]): string => join(base, ...s)

describe('parsePathListEnv', () => {
  it('parsePathListEnv trims, drops empty and non-absolute entries, strips trailing slash', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(parsePathListEnv(' /a/b/ :: /c/d : rel/x :/e/./f')).toEqual(['/a/b', '/c/d', '/e/f'])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toBe('sessiontrace: warning: ignoring non-absolute craftflow exclude entry: rel/x\n')
    } finally {
      warn.mockRestore()
    }
  })

  it('undefined and empty are no entries', () => {
    expect(parsePathListEnv(undefined)).toEqual([])
    expect(parsePathListEnv('')).toEqual([])
    expect(parsePathListEnv(' : ')).toEqual([])
  })
})

describe('resolveCraftflowRoots roots', () => {
  it('env roots win over config and discovery', async () => {
    const r = await resolveCraftflowRoots({ scanRoots: [p('two')] }, { roots: `${p('one')}:${p('nope')}` }, never)
    expect(r).toMatchObject({ roots: [p('one'), p('nope')], source: 'env', missingRoots: [p('nope')] })
  })

  it('config roots when env is absent or blank', async () => {
    for (const roots of [undefined, '', '  ']) {
      const r = await resolveCraftflowRoots({ scanRoots: [p('two'), p('gone')] }, { roots }, never)
      expect(r).toMatchObject({ roots: [p('two'), p('gone')], source: 'config', missingRoots: [p('gone')] })
    }
  })

  it('discovered work-log projects that hold workflows, each walked at depth 0', async () => {
    const r = await resolveCraftflowRoots(undefined, {}, () => Promise.resolve([p('proj-a'), p('plain'), p('proj-b'), p('absent'), p('proj-a')]))
    expect(r).toMatchObject({ roots: [p('proj-a'), p('proj-b')], source: 'discovered', maxDepth: 0, missingRoots: [] })
  })

  it('discovered project: its git worktrees that hold workflows are roots too', async () => {
    const main = p('wt-main')
    const tree = p('wt-main-tree')
    mkdirSync(join(main, '.git', 'worktrees', 'tree'), { recursive: true })
    mkdirSync(join(tree, '.craftflow', 'state', 'workflows'), { recursive: true })
    writeFileSync(join(main, '.git', 'worktrees', 'tree', 'gitdir'), join(tree, '.git') + '\n')
    const r = await resolveCraftflowRoots(undefined, {}, () => Promise.resolve([main]))
    expect(r.roots).toEqual([tree])
  })

  it('discovered callback not called when env roots set', async () => {
    const discovered = vi.fn(() => Promise.resolve([p('proj-a')]))
    await resolveCraftflowRoots(undefined, { roots: p('one') }, discovered)
    expect(discovered).not.toHaveBeenCalled()
    await resolveCraftflowRoots({ scanRoots: [p('two')] }, {}, discovered)
    expect(discovered).not.toHaveBeenCalled()
  })

  it('discovery that finds nothing gives no roots', async () => {
    expect(await resolveCraftflowRoots(undefined, {}, () => Promise.resolve([]))).toMatchObject({ roots: [], source: 'discovered' })
  })

  it('discovery that fails is an error, not an empty result (so it is never mistaken for "no workflows")', async () => {
    await expect(resolveCraftflowRoots(undefined, {}, never)).rejects.toThrow('discovery must not run')
  })

  it('env and config roots keep the default depth, duplicates collapse', async () => {
    const r = await resolveCraftflowRoots({ scanRoots: [p('two'), p('two') + '/'] }, {}, never)
    expect(r.roots).toEqual([p('two')])
    expect(r.maxDepth).toBeUndefined()
  })
})

describe('resolveCraftflowRoots excludes', () => {
  it('env exclude replaces config exclude', async () => {
    const r = await resolveCraftflowRoots({ scanRoots: [p('one')], exclude: [p('one', 'x')] }, { exclude: p('one', 'y') }, never)
    expect(r.exclude).toEqual([p('one', 'y')])
    expect(r.excludeSource).toBe('env')
  })

  it('empty env exclude means no excludes, excludeSource env', async () => {
    const r = await resolveCraftflowRoots({ scanRoots: [p('one')], exclude: [p('one', 'x')] }, { exclude: '' }, never)
    expect(r.exclude).toEqual([])
    expect(r.excludeSource).toBe('env')
  })

  it('config exclude used when env undefined', async () => {
    const r = await resolveCraftflowRoots({ scanRoots: [p('one')], exclude: [p('one', 'x'), 'relative'] }, {}, never)
    expect(r.exclude).toEqual([p('one', 'x')])
    expect(r.excludeSource).toBe('config')
  })

  it('no exclude anywhere gives [] and none', async () => {
    const r = await resolveCraftflowRoots({ scanRoots: [p('one')] }, {}, never)
    expect(r.exclude).toEqual([])
    expect(r.excludeSource).toBe('none')
  })

  it('env exclude applies to config roots and discovered roots', async () => {
    const env = { exclude: p('proj-a') }
    const fromConfig = await resolveCraftflowRoots({ scanRoots: [p('proj-a')] }, env, never)
    expect(fromConfig).toMatchObject({ source: 'config', exclude: [p('proj-a')], excludeSource: 'env' })
    const found = await resolveCraftflowRoots(undefined, env, () => Promise.resolve([p('proj-a')]))
    expect(found).toMatchObject({ source: 'discovered', exclude: [p('proj-a')], excludeSource: 'env' })
  })

  it('malformed config values are ignored', async () => {
    const r = await resolveCraftflowRoots({ scanRoots: 'nope', exclude: 'nope' } as never, {}, () => Promise.resolve([]))
    expect(r).toMatchObject({ source: 'discovered', exclude: [], excludeSource: 'none' })
    // an array of junk is still "config said something": no excludes, source config
    const junk = await resolveCraftflowRoots({ exclude: [5, null] } as never, {}, () => Promise.resolve([]))
    expect(junk).toMatchObject({ exclude: [], excludeSource: 'config' })
  })
})

describe('discovered roots that match an exclude are dropped before collecting', () => {
  const mkProject = (...segments: string[]): string => {
    const dir = join(base, ...segments)
    mkdirSync(join(dir, '.craftflow', 'state', 'workflows'), { recursive: true })
    return dir
  }

  it('a discovered root inside an excluded folder is dropped; the exclude counts as matched', async () => {
    const secret = mkProject('clients', 'acme-private')
    const ok = mkProject('projects', 'ok')
    const r = await resolveCraftflowRoots(undefined, { exclude: p('clients') }, () => Promise.resolve([secret, ok]))
    expect(r.roots).toEqual([ok])
    expect(r.matchedExcludes).toEqual([p('clients')])
    expect(r.source).toBe('discovered')
  })

  it('a discovered root that IS the excluded folder is dropped, whether the exclude is env or config', async () => {
    const ok = mkProject('projects', 'ok2')
    const hidden = mkProject('projects', 'hidden')
    const viaEnv = await resolveCraftflowRoots(undefined, { exclude: hidden }, () => Promise.resolve([hidden, ok]))
    expect(viaEnv.roots).toEqual([ok])
    const viaConfig = await resolveCraftflowRoots({ exclude: [hidden] }, {}, () => Promise.resolve([hidden, ok]))
    expect(viaConfig.roots).toEqual([ok])
  })

  it('identity decides too: another spelling of an excluded folder drops the root', async () => {
    const ok = mkProject('projects', 'ok3')
    const twin = mkProject('projects', 'twin')
    const statId = (path: string) => Promise.resolve(path === '/virtual/spelling' || path === realpathSync(twin) ? { dev: 3, ino: 33 } : null)
    const r = await resolveCraftflowRoots(undefined, { exclude: '/virtual/spelling' }, () => Promise.resolve([twin, ok]), { statId })
    expect(r.roots).toEqual([ok])
    expect(r.matchedExcludes).toEqual(['/virtual/spelling'])
  })

  it('a root below an excluded identity is dropped (ancestor walk)', async () => {
    const parent = mkProject('area', 'one')
    const child = mkProject('area', 'one', 'sub', 'proj')
    const ok = mkProject('projects', 'ok4')
    const statId = (path: string) => Promise.resolve(path === '/virtual/area' || path === realpathSync(parent) ? { dev: 4, ino: 44 } : null)
    const r = await resolveCraftflowRoots(undefined, { exclude: '/virtual/area' }, () => Promise.resolve([child, ok]), { statId })
    expect(r.roots).toEqual([ok])
  })

  it('roots named by env or config are echoed as typed even when excluded (the walk skips them)', async () => {
    const hidden = mkProject('projects', 'hidden2')
    const r = await resolveCraftflowRoots(undefined, { roots: hidden, exclude: hidden }, never)
    expect(r).toMatchObject({ roots: [hidden], source: 'env', matchedExcludes: [] })
    const c = await resolveCraftflowRoots({ scanRoots: [hidden], exclude: [hidden] }, {}, never)
    expect(c).toMatchObject({ roots: [hidden], source: 'config' })
  })

  it('no excludes: nothing is filtered and nothing is matched', async () => {
    const ok = mkProject('projects', 'ok5')
    const r = await resolveCraftflowRoots(undefined, {}, () => Promise.resolve([ok]))
    expect(r).toMatchObject({ roots: [ok], matchedExcludes: [] })
  })
})

describe('resolveCraftflowRoots ignoredEntries (not only stderr)', () => {
  const quiet = (): (() => void) => {
    const w = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    return () => w.mockRestore()
  }
  const find = (r: { ignoredEntries: Array<{ source: string; entry: string; reason: string }> }, source: string) => r.ignoredEntries.filter((e) => e.source === source)

  it('relative and ~ entries of the env lists are returned with a reason', async () => {
    const restore = quiet()
    try {
      const r = await resolveCraftflowRoots(undefined, { roots: `~/x:rel:${p('one')}`, exclude: `~/y:${p('two')}:sub/dir` }, never)
      expect(r.roots).toEqual([p('one')])
      expect(r.exclude).toEqual([p('two')])
      expect(find(r, 'env-roots')).toEqual([
        { source: 'env-roots', entry: '~/x', reason: 'not an absolute path (~ is not expanded)' },
        { source: 'env-roots', entry: 'rel', reason: 'not an absolute path' },
      ])
      expect(find(r, 'env-exclude')).toEqual([
        { source: 'env-exclude', entry: '~/y', reason: 'not an absolute path (~ is not expanded)' },
        { source: 'env-exclude', entry: 'sub/dir', reason: 'not an absolute path' },
      ])
      expect(r.excludeSource).toBe('env')
    } finally {
      restore()
    }
  })

  it('non-string config entries are returned and the valid ones are kept', async () => {
    const restore = quiet()
    try {
      const a = await resolveCraftflowRoots({ scanRoots: [5, null, p('one')], exclude: [{}, '~/z'] }, {}, never)
      expect(a).toMatchObject({ source: 'config', roots: [p('one')], excludeSource: 'config', exclude: [] })
      expect(find(a, 'config-roots').map((e) => [e.entry, e.reason])).toEqual([['5', 'not a string'], ['null', 'not a string']])
      expect(find(a, 'config-exclude').map((e) => [e.entry, e.reason])).toEqual([['{}', 'not a string'], ['~/z', 'not an absolute path (~ is not expanded)']])
    } finally {
      restore()
    }
  })

  it('non-array config values and a non-object section are returned; excludeSource stays truthful (none)', async () => {
    const b = await resolveCraftflowRoots({ scanRoots: 'nope', exclude: 7 }, {}, () => Promise.resolve([]))
    expect(b).toMatchObject({ source: 'discovered', excludeSource: 'none' })
    expect(find(b, 'config-exclude')).toEqual([{ source: 'config-exclude', entry: '7', reason: 'not an array' }])
    expect(find(b, 'config-roots')).toEqual([{ source: 'config-roots', entry: '"nope"', reason: 'not an array' }])
    const c = await resolveCraftflowRoots('text', {}, () => Promise.resolve([]))
    expect(c.ignoredEntries).toEqual([{ source: 'config', entry: '"text"', reason: 'craftflowMetrics is not an object' }])
  })

  it('warns on stderr once per distinct entry per process, but reports it in the payload every time', async () => {
    const w = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const env = { roots: `${p('one')}:rel/once`, exclude: 'rel/once' }
      const a = await resolveCraftflowRoots(undefined, env, never)
      const b = await resolveCraftflowRoots(undefined, env, never)
      expect(w.mock.calls.map((c) => String(c[0]))).toEqual([
        'sessiontrace: warning: ignoring non-absolute craftflow exclude entry: rel/once\n',
        'sessiontrace: warning: ignoring non-absolute craftflow scan root entry: rel/once\n',
      ])
      expect(a.ignoredEntries).toHaveLength(2)
      expect(b.ignoredEntries).toEqual(a.ignoredEntries)
      await resolveCraftflowRoots(undefined, { roots: `${p('one')}:rel/other` }, never)
      expect(w).toHaveBeenCalledTimes(3) // a new distinct entry warns again
    } finally {
      w.mockRestore()
    }
  })

  it('a clean setup has no ignored entries; an overlong junk entry is cut', async () => {
    expect((await resolveCraftflowRoots({ scanRoots: [p('one')] }, {}, never)).ignoredEntries).toEqual([])
    const restore = quiet()
    try {
      const r = await resolveCraftflowRoots(undefined, { exclude: 'x'.repeat(500) }, () => Promise.resolve([]))
      expect(r.ignoredEntries[0]?.entry.length).toBeLessThanOrEqual(200)
    } finally {
      restore()
    }
  })
})
