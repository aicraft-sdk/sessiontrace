import { describe, it, expect } from 'vitest'
import { resolveProjectLabels, rootLabelSegments } from './labels.js'

describe('rootLabelSegments: shortest unique path suffix per root', () => {
  it('a single root is labelled by its folder name', () => {
    expect(rootLabelSegments(['/h/work/app'])).toEqual([['app']])
  })

  it('distinct folder names keep just the name', () => {
    expect(rootLabelSegments(['/h/a', '/h/b'])).toEqual([['a'], ['b']])
  })

  it('two roots with the same folder name get the parent folder as well', () => {
    expect(rootLabelSegments(['/h/one/app', '/h/two/app'])).toEqual([['one', 'app'], ['two', 'app']])
  })

  it('three roots with nested suffix collisions', () => {
    expect(rootLabelSegments(['/a/x/app', '/b/x/app', '/c/app'])).toEqual([['a', 'x', 'app'], ['b', 'x', 'app'], ['c', 'app']])
  })

  it('a root whose whole path is a suffix of another gets its full path, the other a longer one', () => {
    expect(rootLabelSegments(['/x/app', '/y/x/app'])).toEqual([['x', 'app'], ['y', 'x', 'app']])
  })

  it('labels are unique and never empty', () => {
    const labels = rootLabelSegments(['/', '/p/q/app', '/r/q/app', '/s/app']).map((l) => l.join('/'))
    expect(new Set(labels).size).toBe(labels.length)
    expect(labels.every((l) => l !== '')).toBe(true)
  })
})

describe('rootLabelSegments with a minimum length per root', () => {
  it('lengthens a label that must be longer, capped at the full path', () => {
    expect(rootLabelSegments(['/m/app', '/n/other'], [2, 1])).toEqual([['m', 'app'], ['other']])
    expect(rootLabelSegments(['/m/app'], [9])).toEqual([['m', 'app']])
  })
})

describe('resolveProjectLabels: unique against every project string, not only against the other roots', () => {
  const projects = (roots: string[], rels: string[][][], labels: string[][]): string[] =>
    labels.flatMap((l, i) => (rels[i] ?? []).map((r) => [...l, ...r].join('/')))

  it('a nested project of one root never takes the label of another root', () => {
    const roots = ['/m/app', '/n/app/sub', '/o/foo/sub']
    const rels = [[[], ['sub']], [[]], [[]]]
    // by name alone: m/app -> "app", n/app/sub -> "app/sub", and the nested m/app/sub would also be "app/sub"
    const labels = resolveProjectLabels(roots, rels)
    expect(labels).toEqual([['m', 'app'], ['n', 'app', 'sub'], ['foo', 'sub']])
    const all = projects(roots, rels, labels)
    expect(new Set(all).size).toBe(all.length)
    expect(all.sort()).toEqual(['foo/sub', 'm/app', 'm/app/sub', 'n/app/sub'])
  })

  it('roots without collisions keep their shortest labels', () => {
    expect(resolveProjectLabels(['/h/a', '/h/b'], [[[]], [['x']]])).toEqual([['a'], ['b']])
  })

  it('a deeper chain of collisions still ends unique', () => {
    const roots = ['/a/app', '/b/app', '/c/x/app', '/d/app/x']
    const rels = [[[], ['x'], ['x', 'y']], [[], ['x']], [[]], [[], ['y']]]
    const labels = resolveProjectLabels(roots, rels)
    const all = projects(roots, rels, labels)
    expect(new Set(all).size).toBe(all.length)
  })
})
