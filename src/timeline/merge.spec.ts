/**
 * Tests for merge-back arrow computation.
 * Pure Node environment — no browser DOM.
 * Follows anomalies.test.ts pattern.
 *
 * Import path uses .js extension per project ESM convention.
 */
import { describe, it, expect } from 'vitest'
import { computeMergeEdgesFromNodes } from './web-js-timeline-merge.js'

// ---------------------------------------------------------------------------
// Node fixture builder
// ---------------------------------------------------------------------------
function makeNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    nodeId: 'node-1',
    depth: 0,
    x: 0,
    y: 0,
    children: [],
    parallelSiblings: [],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Test 1: empty nodes → []
// ---------------------------------------------------------------------------
describe('computeMergeEdgesFromNodes', () => {
  it('returns [] for empty node array', () => {
    expect(computeMergeEdgesFromNodes([])).toEqual([])
  })

  // -------------------------------------------------------------------------
  // Test 2: no sub-agents → []
  // -------------------------------------------------------------------------
  it('returns [] when no sub-agent nodes exist', () => {
    const nodes = [
      makeNode({ nodeId: 'main-1', depth: 0 }),
      makeNode({ nodeId: 'main-2', depth: 1, children: [] }),
    ]
    expect(computeMergeEdgesFromNodes(nodes)).toEqual([])
  })

  // -------------------------------------------------------------------------
  // Test 3: single sub-agent with next step → edge from terminal to target
  // -------------------------------------------------------------------------
  it('produces one edge for a single sub-agent with a next step', () => {
    // anchor (spawn node in main chain)
    const target = makeNode({ nodeId: 'target-1', depth: 2, x: 400, y: 0 })
    const anchor = makeNode({
      nodeId: 'anchor-1',
      depth: 1,
      x: 200,
      y: 0,
      children: [target],
    })
    // spawn = anchor (not a sibling itself)
    const saNode = makeNode({
      nodeId: 'sa-1',
      depth: 2,
      x: 200,
      y: 50,
      synthetic: 'sub-agent',
      spawnEdge: true,
      parent: anchor,
      children: [],
    })
    // anchor.children includes both spawnEdge and the next step
    // per plan: spawn.children = [sub-agent-synth, ...nextMainChainItems]
    anchor.children = [saNode, target]

    const nodes = [anchor, saNode, target]
    const edges = computeMergeEdgesFromNodes(nodes)
    expect(edges).toHaveLength(1)
    expect(edges[0].fromId).toBe('sa-1')
    expect(edges[0].toId).toBe('target-1')
    expect(edges[0].isFan).toBeFalsy()
  })

  // -------------------------------------------------------------------------
  // Test 4: parallel batch (2 sub-agents, same anchor, same target) → 2 edges
  // -------------------------------------------------------------------------
  it('produces 2 edges for 2 parallel sub-agents with the same target', () => {
    const target = makeNode({ nodeId: 'target-2', depth: 3, x: 600, y: 0 })

    // The anchor for parallel siblings is the "grandparent" of the sibling spawns
    const anchorForSiblings = makeNode({
      nodeId: 'anchor-sib',
      depth: 1,
      children: [target],
    })

    // spawn1 is a sibling: spawn1.isSibling = true, spawn1.parent = anchorForSiblings
    const spawn1 = makeNode({
      nodeId: 'spawn-1',
      depth: 2,
      isSibling: true,
      parent: anchorForSiblings,
      children: [],
    })
    // spawn2 is also a sibling
    const spawn2 = makeNode({
      nodeId: 'spawn-2',
      depth: 2,
      isSibling: true,
      parent: anchorForSiblings,
      children: [],
    })

    const sa1 = makeNode({
      nodeId: 'sa-p1',
      depth: 3,
      x: 400,
      y: 0,
      synthetic: 'sub-agent',
      spawnEdge: true,
      parent: spawn1,
      children: [],
    })
    const sa2 = makeNode({
      nodeId: 'sa-p2',
      depth: 3,
      x: 400,
      y: 80,
      synthetic: 'sub-agent',
      spawnEdge: true,
      parent: spawn2,
      children: [],
    })

    // anchorForSiblings.children must include the target (non-spawnEdge, non-sibling)
    anchorForSiblings.children = [target]

    const nodes = [anchorForSiblings, spawn1, spawn2, sa1, sa2, target]
    const edges = computeMergeEdgesFromNodes(nodes)
    expect(edges).toHaveLength(2)
    const toIds = edges.map(e => e.toId)
    expect(toIds.every(id => id === 'target-2')).toBe(true)
    const fromIds = new Set(edges.map(e => e.fromId))
    expect(fromIds.has('sa-p1')).toBe(true)
    expect(fromIds.has('sa-p2')).toBe(true)
  })

  // -------------------------------------------------------------------------
  // Test 5: last batch (no next step on anchor) → []
  // -------------------------------------------------------------------------
  it('returns [] for last-batch sub-agent (no next step on anchor)', () => {
    // anchor has only a spawnEdge child (the sub-agent), no next step
    const anchor = makeNode({
      nodeId: 'anchor-last',
      depth: 1,
      children: [],
    })
    const saNode = makeNode({
      nodeId: 'sa-last',
      depth: 2,
      x: 200,
      y: 50,
      synthetic: 'sub-agent',
      spawnEdge: true,
      parent: anchor,
      children: [],
    })
    anchor.children = [saNode] // only the sub-agent, no next step

    const nodes = [anchor, saNode]
    const edges = computeMergeEdgesFromNodes(nodes)
    expect(edges).toEqual([])
  })

  // -------------------------------------------------------------------------
  // Test 6: fan cap — 11 sub-agents to same target → single fan edge
  // -------------------------------------------------------------------------
  it('collapses 11 sub-agents to same target into a single fan edge', () => {
    const target = makeNode({ nodeId: 'fan-target', depth: 3, x: 600, y: 0 })
    const anchor = makeNode({
      nodeId: 'fan-anchor',
      depth: 1,
      children: [target],
    })

    const subAgents: Record<string, unknown>[] = []
    for (let i = 0; i < 11; i++) {
      const sa = makeNode({
        nodeId: 'sa-fan-' + i,
        depth: 2,
        x: 400,
        y: i * 50,
        synthetic: 'sub-agent',
        spawnEdge: true,
        parent: anchor,
        children: [],
      })
      subAgents.push(sa)
    }
    // anchor.children = all sub-agents (spawnEdge=true) + target
    anchor.children = [...subAgents, target]

    const nodes = [anchor, ...subAgents, target]
    const edges = computeMergeEdgesFromNodes(nodes)
    expect(edges).toHaveLength(1)
    expect(edges[0].isFan).toBe(true)
    expect(edges[0].count).toBe(11)
    expect(edges[0].toId).toBe('fan-target')
  })

  // -------------------------------------------------------------------------
  // Test 7: isSibling spawn — sub-agent whose spawn.isSibling=true finds target via spawn.parent
  // -------------------------------------------------------------------------
  it('finds target via spawn.parent when spawn.isSibling is true', () => {
    const target = makeNode({ nodeId: 'sib-target', depth: 3, x: 800, y: 0 })

    const grandAnchor = makeNode({
      nodeId: 'grand-anchor',
      depth: 1,
      children: [target],
    })

    const sibSpawn = makeNode({
      nodeId: 'sib-spawn',
      depth: 2,
      isSibling: true,
      parent: grandAnchor,
      children: [],
    })

    const saNode = makeNode({
      nodeId: 'sa-sib',
      depth: 3,
      x: 600,
      y: 100,
      synthetic: 'sub-agent',
      spawnEdge: true,
      parent: sibSpawn, // spawn.isSibling = true → anchor = sibSpawn.parent = grandAnchor
      children: [],
    })

    const nodes = [grandAnchor, sibSpawn, saNode, target]
    const edges = computeMergeEdgesFromNodes(nodes)
    expect(edges).toHaveLength(1)
    expect(edges[0].fromId).toBe('sa-sib')
    expect(edges[0].toId).toBe('sib-target')
  })

  // -------------------------------------------------------------------------
  // Test 8: sub-agent with deeper subtree uses deepest node as terminal
  // -------------------------------------------------------------------------
  it('uses deepest node in sub-agent subtree as terminal', () => {
    const target = makeNode({ nodeId: 'deep-target', depth: 4, x: 800, y: 0 })
    const anchor = makeNode({
      nodeId: 'deep-anchor',
      depth: 1,
      children: [target],
    })

    const saChild = makeNode({
      nodeId: 'sa-deep-child',
      depth: 4,
      x: 600,
      y: 50,
      children: [],
    })
    const saNode = makeNode({
      nodeId: 'sa-deep-root',
      depth: 3,
      x: 400,
      y: 50,
      synthetic: 'sub-agent',
      spawnEdge: true,
      parent: anchor,
      children: [saChild],
    })

    anchor.children = [saNode, target]

    const nodes = [anchor, saNode, saChild, target]
    const edges = computeMergeEdgesFromNodes(nodes)
    expect(edges).toHaveLength(1)
    // Terminal should be the deepest child, not the sub-agent root
    expect(edges[0].fromId).toBe('sa-deep-child')
    expect(edges[0].toId).toBe('deep-target')
  })
})
