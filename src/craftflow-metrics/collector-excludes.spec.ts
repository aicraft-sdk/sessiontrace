import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { buildCraftflowFixtureTree } from '../__fixtures__/craftflow-metrics/build-tree.js'
import { collectCraftflowMetrics } from './collector.js'
import { caseFold, matchExclude, probeCaseInsensitive } from './excludes.js'

const W = '.craftflow/state/workflows'
let tree: { root: string; cleanup(): void }
const made: string[] = []

const mk = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}
const put = (root: string, rel: string, content: string): void => {
  const f = join(root, rel)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, content)
}
const started = (wf: string): string => JSON.stringify({ ts: '2026-09-01T10:00:00Z', wf, event: 'workflow_started', phase: 'BUILD' }) + '\n'
const has = (r: { workflows: Array<{ workflowUuid: string }> }, id: string): boolean => r.workflows.some((w) => w.workflowUuid === id)

beforeAll(() => {
  tree = buildCraftflowFixtureTree()
})
afterAll(() => {
  tree.cleanup()
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('exclude matching beyond the exact lexical path', () => {
  it('baseline: the exact path excludes, and nothing else changes', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [join(tree.root, 'own', 'sprout')], caseInsensitive: false })
    expect(has(r, 'wf6')).toBe(false)
    expect(has(r, 'wf1')).toBe(true)
  })

  it('a different spelling in case excludes when the volume ignores case (real path resolves it, or the case-folded compare does)', async () => {
    const spelled = join(tree.root, 'OWN', 'Sprout')
    expect(has(await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [spelled], caseInsensitive: true }), 'wf6')).toBe(false)
    // With folding off the spelling only matches where the file system itself resolves it (a case-insensitive volume).
    const excluded = has(await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [spelled], caseInsensitive: false }), 'wf6') === false
    expect(excluded).toBe(existsSync(spelled))
  })

  it('case folding compares lexically for entries that are not on disk, and only when asked', () => {
    const entries = [{ given: '/R/Own/Gone', real: '/R/Own/Gone', id: null, matched: false }]
    expect(matchExclude(entries, '/r/own/gone', '/r/own/gone', caseFold(false))).toBeNull()
    expect(matchExclude(entries, '/r/own/gone', '/r/own/gone', caseFold(true))).toBe(entries[0])
    expect(entries[0]?.matched).toBe(true)
    // inside an excluded folder, in either spelling
    const e2 = [{ given: '/R/Own', real: '/R/Own', id: null, matched: false }]
    expect(matchExclude(e2, '/r/own/sub/x', '/r/own/sub/x', caseFold(true))).toBe(e2[0])
    expect(matchExclude([{ given: '/r/own', real: '/r/own', id: null, matched: false }], '/r/owner', '/r/owner', caseFold(true))).toBeNull()
  })

  it('a symlink path to the excluded folder excludes it', async () => {
    const alias = join(mk('tt-cfm-alias-'), 'alias')
    symlinkSync(join(tree.root, 'own', 'sprout'), alias)
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [alias], caseInsensitive: false })
    expect(has(r, 'wf6')).toBe(false)
    expect(r.diagnostics.unmatchedExcludes).toEqual([])
  })

  it('the real path spelling excludes when the root is given through a link (and the other way round)', async () => {
    const real = realpathSync(tree.root)
    const aliasRoot = join(mk('tt-cfm-aliasroot-'), 'root')
    symlinkSync(real, aliasRoot)
    const viaAlias = await collectCraftflowMetrics({ scanRoots: [aliasRoot], exclude: [join(real, 'own', 'sprout')], caseInsensitive: false })
    expect(has(viaAlias, 'wf6')).toBe(false)
    const viaReal = await collectCraftflowMetrics({ scanRoots: [real], exclude: [join(aliasRoot, 'own', 'sprout')], caseInsensitive: false })
    expect(has(viaReal, 'wf6')).toBe(false)
  })

  it('a project whose workflows directory resolves inside an excluded folder is skipped', async () => {
    const root = mk('tt-cfm-inside-')
    put(root, `own/sprout/${W}/w6.events.jsonl`, started('w6'))
    mkdirSync(join(root, 'p', '.craftflow', 'state'), { recursive: true })
    symlinkSync(join(root, 'own', 'sprout', '.craftflow', 'state', 'workflows'), join(root, 'p', '.craftflow', 'state', 'workflows'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [join(root, 'own', 'sprout')], caseInsensitive: false })
    expect(r.workflows).toEqual([])
    expect(r.projectsScanned).toEqual([])
  })

  it('the same folder under another spelling is excluded by file identity (injected stat)', async () => {
    const target = join(tree.root, 'own', 'sprout')
    const same = (p: string): boolean => p === '/virtual/other-spelling' || p === target || p === realpathSync(target)
    const statId = (p: string) => Promise.resolve(same(p) ? { dev: 1, ino: 77 } : null)
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: ['/virtual/other-spelling'], caseInsensitive: false, statId })
    expect(has(r, 'wf6')).toBe(false)
    expect(has(r, 'wf1')).toBe(true)
    expect(r.diagnostics.unmatchedExcludes).toEqual([]) // it matched, through its identity
  })

  it('a directory excluded by identity is not descended into at all', async () => {
    const root = mk('tt-cfm-noscent-')
    mkdirSync(join(root, 'keep'), { recursive: true })
    mkdirSync(join(root, 'skipme', 'a', 'b', 'c'), { recursive: true })
    const skipReal = join(realpathSync(root), 'skipme')
    const statId = (p: string) => Promise.resolve(p === '/virtual/skip' || p === skipReal || p === join(root, 'skipme') ? { dev: 2, ino: 22 } : null)
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: ['/virtual/skip'], caseInsensitive: false, statId })
    expect(r.diagnostics.dirsVisited).toBe(3) // the root, keep and skipme itself (recognised, then left); its three levels below were never visited
    const all = await collectCraftflowMetrics({ scanRoots: [root], exclude: [], caseInsensitive: false })
    expect(all.diagnostics.dirsVisited).toBe(6)
  })

  it('an exclude whose identity matches nothing is still reported as unmatched, and excludes nothing', async () => {
    const statId = (p: string) => Promise.resolve(p === '/virtual/never' ? { dev: 1, ino: 5 } : null)
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: ['/virtual/never'], caseInsensitive: false, statId })
    expect(has(r, 'wf6')).toBe(true)
    expect(r.diagnostics.unmatchedExcludes).toEqual(['/virtual/never'])
  })

  it('a project whose workflows dir resolves inside an excluded identity subtree is skipped (ancestor identity walk)', async () => {
    const root = mk('tt-cfm-identity-')
    put(root, `alt/x/${W}/w.events.jsonl`, started('w'))
    put(root, `q/${W}/q.events.jsonl`, started('q'))
    mkdirSync(join(root, 'p', '.craftflow', 'state'), { recursive: true })
    symlinkSync(join(root, 'alt', 'x', '.craftflow', 'state', 'workflows'), join(root, 'p', '.craftflow', 'state', 'workflows'))
    const altReal = join(realpathSync(root), 'alt', 'x')
    const statId = (p: string) => Promise.resolve(p === '/virtual/spelling' || p === altReal ? { dev: 1, ino: 9 } : null)
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: ['/virtual/spelling'], caseInsensitive: false, statId })
    expect(r.workflows.map((w) => w.workflowUuid)).toEqual(['q'])
    expect(r.diagnostics.unmatchedExcludes).toEqual([])
  })

  it.skipIf(process.platform !== 'darwin')('the macOS firmlink spelling of an excluded folder is excluded', async () => {
    const spelled = join('/System/Volumes/Data', realpathSync(join(tree.root, 'own', 'sprout')))
    if (!existsSync(spelled)) return
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [spelled] })
    expect(has(r, 'wf6')).toBe(false)
    expect(r.diagnostics.unmatchedExcludes).toEqual([])
  })

  it('an exclude that does not exist stays lexical; entries that matched nothing are reported', async () => {
    const gone = join(tree.root, 'never', 'there')
    const hit = join(tree.root, 'own', 'sprout')
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [hit, gone], caseInsensitive: false })
    expect(r.diagnostics.unmatchedExcludes).toEqual([gone])
    expect(r.excludedPaths.sort()).toEqual([gone, hit].sort())
  })

  it('an excluded root counts as matched', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [join(tree.root, 'a')], exclude: [join(tree.root, 'a')], caseInsensitive: false })
    expect(r.diagnostics.unmatchedExcludes).toEqual([])
  })

  it('no excludes, nothing unmatched', async () => {
    expect((await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })).diagnostics.unmatchedExcludes).toEqual([])
  })
})

describe('probeCaseInsensitive', () => {
  it('agrees with what the volume does with a differently cased name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-cfm-Case-'))
    made.push(dir)
    const swapped = [...basename(dir)].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('')
    expect(await probeCaseInsensitive(dir)).toBe(existsSync(join(dirname(dir), swapped)))
  })

  it('a name without letters, or a path that is not there, is case-sensitive', async () => {
    expect(await probeCaseInsensitive('/')).toBe(false)
    expect(await probeCaseInsensitive(join(tmpdir(), 'tt-cfm-missing-XYZ-nope'))).toBe(false)
  })
})
