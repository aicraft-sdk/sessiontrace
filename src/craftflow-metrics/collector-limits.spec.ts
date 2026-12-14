import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildCraftflowFixtureTree } from '../__fixtures__/craftflow-metrics/build-tree.js'
import { collectCraftflowMetrics, DEFAULT_MAX_BYTES, DEFAULT_MAX_DIRS, DEFAULT_MAX_MS } from './collector.js'

const W = '.craftflow/state/workflows'
let tree: { root: string; cleanup(): void }
const made: string[] = []
const isRoot = process.getuid?.() === 0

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
const ids = (r: { workflows: Array<{ project: string; workflowUuid: string }> }): string[] => r.workflows.map((w) => `${w.project}:${w.workflowUuid}`).sort()

beforeAll(() => {
  tree = buildCraftflowFixtureTree()
})
afterAll(() => {
  tree.cleanup()
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('budgets', () => {
  it('defaults: 20000 directories, 60 s, 256 MiB', () => {
    expect([DEFAULT_MAX_DIRS, DEFAULT_MAX_MS, DEFAULT_MAX_BYTES]).toEqual([20_000, 60_000, 256 * 1024 * 1024])
  })

  it('a complete collection is not truncated and counts the directories it visited', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
    expect(r.diagnostics.truncated).toBeNull()
    expect(r.diagnostics.dirsVisited).toBeGreaterThan(8)
  })

  it('a directory budget stops the walk, keeps what was found and says why', async () => {
    const full = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [], maxDirs: 3 })
    expect(r.diagnostics.truncated).toEqual({ reason: 'directories' })
    expect(r.diagnostics.dirsVisited).toBe(3)
    expect(r.workflows.length).toBeGreaterThan(0)
    expect(r.workflows.length).toBeLessThan(full.workflows.length)
  })

  it('a time budget stops the walk (fake clock)', async () => {
    let t = 0
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [], maxMs: 2500, now: () => (t += 1000) })
    expect(r.diagnostics.truncated).toEqual({ reason: 'time' })
    expect(r.workflows.length).toBeLessThan(6)
  })

  it('a total-bytes budget stops reading after the files that fit', async () => {
    const root = mk('tt-cfm-bytes-')
    const line = started('x')
    for (const id of ['a', 'b', 'c']) put(root, `${id}/${W}/${id}.events.jsonl`, line)
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [], maxBytes: line.length * 2 })
    expect(r.diagnostics.truncated).toEqual({ reason: 'bytes' })
    expect(ids(r)).toEqual(['a:a', 'b:b'])
  })

  it('an aborted signal stops everything with reason aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [], signal: ac.signal })
    expect(r.diagnostics.truncated).toEqual({ reason: 'aborted' })
    expect(r.workflows).toEqual([])
  })

  it('exclude entries are not called unmatched when the walk was cut short', async () => {
    const r = await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [join(tree.root, 'zzz')], maxDirs: 2 })
    expect(r.diagnostics.truncated).not.toBeNull()
    expect(r.diagnostics.unmatchedExcludes).toEqual([])
  })

  it('yields to the event loop between files', async () => {
    const spy = vi.spyOn(globalThis, 'setImmediate')
    try {
      await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] })
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(6) // at least one per workflow file read
    } finally {
      spy.mockRestore()
    }
  })
})

describe('the same workflows are never counted twice', () => {
  it('two projects whose workflows directory is the same real directory count once', async () => {
    const root = mk('tt-cfm-dedupe-')
    put(root, `p1/${W}/w.events.jsonl`, started('w'))
    mkdirSync(join(root, 'p2', '.craftflow', 'state'), { recursive: true })
    symlinkSync(join(root, 'p1', '.craftflow', 'state', 'workflows'), join(root, 'p2', '.craftflow', 'state', 'workflows'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(ids(r)).toEqual(['p1:w'])
    expect(r.projectsScanned).toEqual(['p1'])
    expect(r.diagnostics.duplicateWorkflowDirs).toBe(1)
  })

  it('a symlinked project directory is not walked, only counted', async () => {
    const root = mk('tt-cfm-linked-')
    put(root, `real/${W}/w.events.jsonl`, started('w'))
    symlinkSync(join(root, 'real'), join(root, 'alias'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(ids(r)).toEqual(['real:w'])
    expect(r.diagnostics.linkedDirs).toBe(1)
  })
})

describe('diagnostic buckets stay separate', () => {
  it('outside-root links are a security bucket, not "unreadable"', async () => {
    const outside = mk('tt-cfm-out-')
    put(outside, 'wf/leak.events.jsonl', started('leak'))
    const root = mk('tt-cfm-outroot-')
    mkdirSync(join(root, 'p', '.craftflow', 'state'), { recursive: true })
    symlinkSync(join(outside, 'wf'), join(root, 'p', '.craftflow', 'state', 'workflows'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(r.diagnostics).toMatchObject({ outsideRoot: ['p'], unreadableDirs: [], skippedFiles: [], invalidContent: [] })
  })

  it('invalid content (bad artifact JSON, non-string event fields) is its own bucket and keeps the workflow when it can', async () => {
    const root = mk('tt-cfm-invalid-')
    put(root, `p/${W}/bad.json`, '{ broken')
    put(root, `p/${W}/arr.json`, '[1]')
    put(root, `p/${W}/typed.events.jsonl`, '{"event":"agent_started","phase":3,"agent":{}}\n')
    put(root, `p/${W}/ok.events.jsonl`, started('ok'))
    const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
    expect(ids(r)).toEqual(['p:ok', 'p:typed'])
    expect([...r.diagnostics.invalidContent].sort()).toEqual(['p/arr.json', 'p/bad.json', 'p/typed.events.jsonl'])
    expect(r.diagnostics.skippedFiles).toEqual([])
  })

  it.skipIf(isRoot)('an unreadable workflows directory is "unreadable"; an inaccessible parent is only counted', async () => {
    const root = mk('tt-cfm-denied-')
    put(root, `a/${W}/w.events.jsonl`, started('w'))
    chmodSync(join(root, 'a', '.craftflow', 'state', 'workflows'), 0o000)
    put(root, `b/${W}/w.events.jsonl`, started('w'))
    chmodSync(join(root, 'b', '.craftflow'), 0o000)
    try {
      const r = await collectCraftflowMetrics({ scanRoots: [root], exclude: [] })
      expect(r.diagnostics.unreadableDirs).toEqual(['a/.craftflow/state/workflows'])
      expect(r.diagnostics.inaccessibleDirs).toBe(1)
      expect(r.workflows).toEqual([])
    } finally {
      chmodSync(join(root, 'a', '.craftflow', 'state', 'workflows'), 0o755)
      chmodSync(join(root, 'b', '.craftflow'), 0o755)
    }
  })
})
