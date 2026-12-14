import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildCraftflowFixtureTree, readCraftflowManifest } from '../__fixtures__/craftflow-metrics/build-tree.js'
import { collectCraftflowMetrics, MAX_EVENTS_BYTES } from './collector.js'
import { isInside } from '../__fixtures__/worklog/fs-recorder.js'

// Every path the collector hands to fs is recorded: "reads nothing but workflow files inside the roots" is asserted.
const fsAccess = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('fs', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs')>(), fsAccess.paths))
vi.mock('fs/promises', async (orig) => (await import('../__fixtures__/worklog/fs-recorder.js')).recordFs(await orig<typeof import('fs/promises')>(), fsAccess.paths))

const W = '.craftflow/state/workflows'
let tree: { root: string; cleanup(): void }
const made: string[] = []

function mk(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

function put(root: string, rel: string, content: string): void {
  const f = join(root, rel)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, content)
}

const started = (wf: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts: '2026-09-01T10:00:00Z', wf, event: 'workflow_started', phase: 'BUILD', ...extra }) + '\n'

const ids = (r: { workflows: Array<{ project: string; workflowUuid: string }> }): string[] => r.workflows.map((w) => `${w.project}:${w.workflowUuid}`).sort()

beforeAll(() => {
  tree = buildCraftflowFixtureTree()
})
afterAll(() => {
  tree.cleanup()
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('craftflow fixture tree materializer', () => {
  it('materialized tree writes every manifest entry', () => {
    const manifest = readCraftflowManifest()
    const names = Object.keys(manifest.files)
    expect(names.length).toBeGreaterThanOrEqual(9)
    for (const name of names) {
      expect(readFileSync(join(tree.root, name), 'utf8'), name).toBe(manifest.files[name])
    }
  })

  it('cleanup removes the temp root', () => {
    const own = buildCraftflowFixtureTree()
    expect(existsSync(own.root)).toBe(true)
    own.cleanup()
    expect(existsSync(own.root)).toBe(false)
  })

  it('node_modules subtree exists on disk but is skipped by the collector', async () => {
    expect(existsSync(join(tree.root, 'c', 'node_modules', 'x', W, 'wf5.events.jsonl'))).toBe(true)
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
    expect(ids(r).some((i) => i.endsWith(':wf5'))).toBe(false)
    expect(r.projectsScanned.some((p) => p.includes('node_modules'))).toBe(false)
  })
})

describe('collectCraftflowMetrics', () => {
  it('finds every workflow of the fixture with root-relative projects', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
    expect(ids(r)).toEqual(['a:wf1', 'a:wf2', 'b2:wf4', 'b:wf3', 'deep/x/y:wf7', 'own/sprout:wf6'])
    expect(r.projectsScanned).toEqual(['a', 'b', 'b2', 'deep/x/y', 'own/sprout'])
    expect(r.projectCursorMarkers).toEqual(['b'])
    expect(r.diagnostics).toEqual({ unreadableDirs: [], skippedFiles: [], invalidContent: [], outsideRoot: [], inaccessibleDirs: 0, linkedDirs: 0, duplicateWorkflowDirs: 0, unmatchedExcludes: [], dirsVisited: expect.any(Number), truncated: null })
  })

  it('exclude drops own/sprout', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [join(tree.root, 'own', 'sprout')] })
    expect(ids(r)).toEqual(['a:wf1', 'a:wf2', 'b2:wf4', 'b:wf3', 'deep/x/y:wf7'])
    expect(r.excludedPaths).toEqual([join(tree.root, 'own', 'sprout')])
  })

  it('an excluded root yields nothing', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [join(tree.root, 'a')], exclude: [join(tree.root, 'a')] })
    expect(r.workflows).toEqual([])
    expect(r.projectsScanned).toEqual([])
  })

  it('maxDepth caps the walk', async () => {
    const at = async (maxDepth: number) => ids(await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [], maxDepth }))
    expect(await at(0)).toEqual([])
    expect((await at(2)).includes('deep/x/y:wf7')).toBe(false)
    expect((await at(2)).includes('own/sprout:wf6')).toBe(true)
    expect((await at(3)).includes('deep/x/y:wf7')).toBe(true)
  })

  it('with several roots the project path starts with the root folder name', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [join(tree.root, 'a'), join(tree.root, 'deep')], exclude: [] })
    expect(ids(r)).toEqual(['a:wf1', 'a:wf2', 'deep/x/y:wf7'])
    expect(r.workflows.find((w) => w.workflowUuid === 'wf7')?.pathSegments).toEqual(['deep', 'x', 'y'])
    expect(r.workflows.find((w) => w.workflowUuid === 'wf1')?.pathSegments).toEqual(['a'])
  })

  it('a single root keeps un-prefixed segments and a root that is a project is "."', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [join(tree.root, 'a')], exclude: [] })
    expect(r.workflows.map((w) => [w.project, w.pathSegments])).toEqual([['.', []], ['.', []]])
  })

  it('disambiguate labels a single root by its folder name, never "."', async () => {
    const root = mk('tt-cfm-label-')
    put(root, `app/${W}/w.events.jsonl`, started('w'))
    const r = await collectCraftflowMetrics({ scanRoots: [join(root, 'app')], exclude: [], disambiguate: true })
    expect(r.workflows.map((w) => [w.project, w.pathSegments])).toEqual([['app', ['app']]])
    expect(r.projectsScanned).toEqual(['app'])
  })

  it('two roots with the same folder name stay separate and filterable by their parent folder', async () => {
    const root = mk('tt-cfm-same-')
    put(root, `one/app/${W}/w1.events.jsonl`, started('w1'))
    put(root, `two/app/${W}/w2.events.jsonl`, started('w2'))
    put(root, `two/app/sub/${W}/w3.events.jsonl`, started('w3'))
    const r = await collectCraftflowMetrics({ scanRoots: [join(root, 'one', 'app'), join(root, 'two', 'app')], exclude: [], disambiguate: true })
    expect(ids(r)).toEqual(['one/app:w1', 'two/app/sub:w3', 'two/app:w2'])
    expect(r.workflows.find((w) => w.workflowUuid === 'w3')?.pathSegments).toEqual(['two', 'app', 'sub'])
    expect(r.projectsScanned).toEqual(['one/app', 'two/app', 'two/app/sub'])
  })

  it('no two distinct projects share a project string, even when a root label meets another root\'s nested path', async () => {
    const root = mk('tt-cfm-uniq-')
    for (const p of ['m/app', 'm/app/sub', 'n/app/sub', 'o/foo/sub']) put(root, `${p}/${W}/${p.replace(/\//g, '-')}.events.jsonl`, started(p))
    const r = await collectCraftflowMetrics({ scanRoots: [join(root, 'm', 'app'), join(root, 'n', 'app', 'sub'), join(root, 'o', 'foo', 'sub')], exclude: [] })
    expect(r.projectsScanned).toEqual(['foo/sub', 'm/app', 'm/app/sub', 'n/app/sub'])
    expect(r.workflows).toHaveLength(4)
    for (const w of r.workflows) expect(w.project).toBe(w.pathSegments.join('/'))
    expect(new Set(r.workflows.map((w) => w.project)).size).toBe(4)
  })

  it('without disambiguate a single root keeps the old project paths (parity)', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
    expect(r.projectsScanned).toEqual(['a', 'b', 'b2', 'deep/x/y', 'own/sprout'])
  })

  it('the same root twice is walked once', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [join(tree.root, 'a'), join(tree.root, 'a')], exclude: [] })
    expect(ids(r)).toEqual(['.:wf1', '.:wf2'])
  })

  it('a missing root is reported and the other roots still produce results', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [join(tree.root, 'nope'), join(tree.root, 'b')], exclude: [] })
    expect(r.diagnostics.unreadableDirs).toEqual([join(tree.root, 'nope')])
    expect(ids(r)).toEqual(['b:wf3'])
  })

  it('malformed and non-object lines are counted, never fatal', async () => {
    const root = mk('tt-cfm-bad-')
    put(root, `p/${W}/w.events.jsonl`, started('w') + 'not json\n\n42\nnull\n[1,2]\n"str"\n{"ts":"2026-09-01T10:01:00Z","event":"workflow_completed"}\n')
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(r.workflows).toHaveLength(1)
    expect(r.workflows[0]).toMatchObject({ eventCount: 2, parseErrors: 5, durationSeconds: 60 })
  })

  it('a malformed or non-object artifact is not a workflow', async () => {
    const root = mk('tt-cfm-art-')
    put(root, `p/${W}/a.json`, '{ broken')
    put(root, `p/${W}/b.json`, '[1,2]')
    put(root, `p/${W}/c.json`, '{"workflow_type":"PLAN"}')
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(r.workflows.map((w) => [w.workflowUuid, w.workflowType])).toEqual([['c', 'PLAN']])
  })

  it('a workflow with non-string fields is kept with normalized values', async () => {
    const root = mk('tt-cfm-throw-')
    put(root, `p/${W}/bad.events.jsonl`, '{"event":"agent_started","decision":5,"phase":{},"agent":9}\n')
    put(root, `p/${W}/ok.events.jsonl`, started('ok'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(ids(r)).toEqual(['p:bad', 'p:ok'])
    expect(r.workflows.find((w) => w.workflowUuid === 'bad')?.agentInvocations).toEqual({ unknown: 1 })
  })

  it('agent and phase names that collide with Object.prototype members count as plain names', async () => {
    const root = mk('tt-cfm-proto-')
    put(root, `p/${W}/w.events.jsonl`, started('w') + '{"ts":"2026-09-01T10:00:00Z","event":"agent_started","agent":"constructor","phase":"toString"}\n{"ts":"2026-09-01T10:00:30Z","event":"agent_completed","agent":"constructor","phase":"toString"}\n')
    const [w] = (await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })).workflows
    expect(w?.agentInvocations).toEqual({ constructor: 1 })
    expect(w?.phaseSeconds).toEqual({ toString: 30 })
  })

  it('a log over the size cap is skipped and reported without being read', async () => {
    const root = mk('tt-cfm-big-')
    put(root, `p/${W}/big.events.jsonl`, '')
    truncateSync(join(root, `p/${W}/big.events.jsonl`), MAX_EVENTS_BYTES + 1)
    put(root, `p/${W}/ok.events.jsonl`, started('ok'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(ids(r)).toEqual(['p:ok'])
    expect(r.diagnostics.skippedFiles).toEqual(['p/big.events.jsonl'])
  })

  it('links are not followed: a loop and an outside tree add nothing, and a workflow file that is a link is skipped', async () => {
    const outside = mk('tt-cfm-outside-')
    put(outside, `secret/${W}/leak.events.jsonl`, started('leak'))
    put(outside, 'target.json', '{"workflow_type":"LEAK"}')
    const root = mk('tt-cfm-links-')
    put(root, `p/${W}/ok.events.jsonl`, started('ok'))
    symlinkSync(root, join(root, 'p', 'loop'))
    symlinkSync(join(outside, 'secret'), join(root, 'p', 'out'))
    symlinkSync(join(outside, 'target.json'), join(root, 'p', W, 'linked.json'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(ids(r)).toEqual(['p:ok'])
    expect(r.diagnostics.skippedFiles).toEqual(['p/linked.json'])
  })

  it('an events log that is a link, or a directory named like one, is skipped and reported', async () => {
    const outside = mk('tt-cfm-evlink-')
    put(outside, 'real.events.jsonl', started('leak'))
    const root = mk('tt-cfm-evroot-')
    put(root, `p/${W}/ok.events.jsonl`, started('ok'))
    symlinkSync(join(outside, 'real.events.jsonl'), join(root, 'p', W, 'linked.events.jsonl'))
    mkdirSync(join(root, 'p', W, 'dir.events.jsonl'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(ids(r)).toEqual(['p:ok'])
    expect(r.diagnostics.skippedFiles).toEqual(['p/dir.events.jsonl', 'p/linked.events.jsonl'])
  })

  it('a workflows directory that links outside the root is not read', async () => {
    const outside = mk('tt-cfm-wfout-')
    put(outside, 'wf/leak.events.jsonl', started('leak'))
    const root = mk('tt-cfm-wflink-')
    mkdirSync(join(root, 'p', '.craftflow', 'state'), { recursive: true })
    symlinkSync(join(outside, 'wf'), join(root, 'p', '.craftflow', 'state', 'workflows'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(r.workflows).toEqual([])
    expect(r.projectsScanned).toEqual([])
    expect(r.diagnostics).toMatchObject({ outsideRoot: ['p'], unreadableDirs: [] })
  })

  it('touches only directories inside the root and opens only workflow files', async () => {
    fsAccess.paths.length = 0
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
    expect(r.workflows.length).toBe(6)
    expect(fsAccess.paths.length).toBeGreaterThan(20) // the recorder really sees the collector's node:fs/promises calls
    const real = new Set([tree.root, readlinkSafe(tree.root)])
    // The one path outside the root is the case probe: a stat (no read) of the root's own name with its letter case flipped.
    const caseProbe = (p: string): boolean => [...real].some((root) => dirname(p) === dirname(root) && p.toLowerCase() === root.toLowerCase())
    const outside = [...new Set(fsAccess.paths)].filter((p) => ![...real].some((root) => isInside(p, root)) && !caseProbe(p))
    expect(outside).toEqual([])
    const readFiles = [...new Set(fsAccess.paths)].filter((p) => /\.(jsonl|json)$/.test(p))
    expect(readFiles.every((p) => p.includes(`${W}/`) || p.endsWith('/cursor-wf.json'))).toBe(true)
  })
})

function readlinkSafe(p: string): string {
  // macOS temp dirs live behind /var -> /private/var; realpath is what the collector compares against.
  return existsSync(p) ? realpathSync(p) : p
}
