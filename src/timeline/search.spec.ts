/**
 * Phase 04 — Search & filter on timeline canvas
 *
 * The search module (web-js-timeline-search.ts) exports both TIMELINE_SEARCH_JS
 * (the browser string) AND pure TypeScript helper functions so they can be
 * tested in a Node environment without a DOM.
 *
 * We test the pure helpers directly:
 *   - filterNodes()   — apply query + filter chips to an array of node objects
 *   - encodeUrlHash() — serialize filter state → hash string
 *   - decodeUrlHash() — parse hash string → filter state
 */

import { describe, it, expect } from 'vitest'
import {
  filterNodes,
  encodeUrlHash,
  decodeUrlHash,
  type SearchFilter,
  type GraphNode,
} from './web-js-timeline-search.js'

// Helper: build a minimal GraphNode for tests
function makeNode(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    nodeId: overrides.nodeId ?? 'n-' + Math.random(),
    hookType: overrides.hookType ?? 'PreToolUse',
    toolName: overrides.toolName ?? null,
    toolInput: overrides.toolInput ?? null,
    toolOutput: overrides.toolOutput ?? null,
    prompt: overrides.prompt ?? null,
    synthetic: overrides.synthetic ?? undefined,
    resultStatus: overrides.resultStatus ?? null,
    ...overrides,
  }
}

function emptyFilter(): SearchFilter {
  return { query: '', tools: [], errorsOnly: false, since: null, tag: null }
}

// ---------------------------------------------------------------------------
// filterNodes — no filters
// ---------------------------------------------------------------------------
describe('filterNodes — no filters', () => {
  it('returns all nodes when filter is empty', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: 'Bash' }),
      makeNode({ toolName: 'Read' }),
      makeNode({ toolName: 'Edit' }),
    ]
    const { matched, dimmed } = filterNodes(nodes, emptyFilter())
    expect(matched).toHaveLength(3)
    expect(dimmed).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// filterNodes — query string
// ---------------------------------------------------------------------------
describe('filterNodes — query string', () => {
  it('matches nodes by toolName', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: 'Bash', toolInput: null }),
      makeNode({ toolName: 'Read', toolInput: null }),
      makeNode({ toolName: 'Edit', toolInput: null }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), query: 'Bash' }
    const { matched, dimmed } = filterNodes(nodes, filter)
    expect(matched.map(n => n.toolName)).toEqual(['Bash'])
    expect(dimmed).toHaveLength(2)
  })

  it('matches nodes by toolInput content', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: 'Read', toolInput: '{"file_path":"/src/foo.ts"}' }),
      makeNode({ toolName: 'Read', toolInput: '{"file_path":"/src/bar.ts"}' }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), query: 'foo' }
    const { matched, dimmed } = filterNodes(nodes, filter)
    expect(matched).toHaveLength(1)
    expect(dimmed).toHaveLength(1)
  })

  it('is case-insensitive', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: 'bash' }),
      makeNode({ toolName: 'Read' }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), query: 'BASH' }
    const { matched } = filterNodes(nodes, filter)
    expect(matched).toHaveLength(1)
  })

  it('matches prompt text for UserPromptSubmit nodes', () => {
    const nodes: GraphNode[] = [
      makeNode({ hookType: 'UserPromptSubmit', toolName: null, prompt: 'refactor the auth module' }),
      makeNode({ hookType: 'UserPromptSubmit', toolName: null, prompt: 'add a new endpoint' }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), query: 'auth' }
    const { matched } = filterNodes(nodes, filter)
    expect(matched).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// filterNodes — errorsOnly
// ---------------------------------------------------------------------------
describe('filterNodes — errorsOnly', () => {
  it('keeps only error-flagged nodes', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: 'Bash', resultStatus: 'error' }),
      makeNode({ toolName: 'Read', resultStatus: 'ok' }),
      makeNode({ toolName: 'Edit', resultStatus: null }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), errorsOnly: true }
    const { matched, dimmed } = filterNodes(nodes, filter)
    expect(matched).toHaveLength(1)
    expect(matched[0].toolName).toBe('Bash')
    expect(dimmed).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// filterNodes — tools chip
// ---------------------------------------------------------------------------
describe('filterNodes — tools chip', () => {
  it('filters to specified tool names', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: 'Read' }),
      makeNode({ toolName: 'Edit' }),
      makeNode({ toolName: 'Bash' }),
      makeNode({ toolName: 'Grep' }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), tools: ['Read', 'Edit'] }
    const { matched, dimmed } = filterNodes(nodes, filter)
    expect(matched.map(n => n.toolName).sort()).toEqual(['Edit', 'Read'])
    expect(dimmed).toHaveLength(2)
  })

  it('includes synthetic nodes even when tools filter is active', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: null, synthetic: 'main-agent' }),
      makeNode({ toolName: 'Bash' }),
      makeNode({ toolName: 'Read' }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), tools: ['Read'] }
    const { matched } = filterNodes(nodes, filter)
    // synthetic nodes pass through regardless of tool filter
    expect(matched.some(n => n.synthetic === 'main-agent')).toBe(true)
    expect(matched.some(n => n.toolName === 'Read')).toBe(true)
    expect(matched.some(n => n.toolName === 'Bash')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// filterNodes — empty result
// ---------------------------------------------------------------------------
describe('filterNodes — empty result', () => {
  it('returns empty matched array when nothing matches', () => {
    const nodes: GraphNode[] = [
      makeNode({ toolName: 'Read' }),
      makeNode({ toolName: 'Edit' }),
    ]
    const filter: SearchFilter = { ...emptyFilter(), query: 'xyzzy_no_match' }
    const { matched, dimmed } = filterNodes(nodes, filter)
    expect(matched).toHaveLength(0)
    expect(dimmed).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// encodeUrlHash / decodeUrlHash round-trip
// ---------------------------------------------------------------------------
describe('URL hash round-trip', () => {
  it('round-trips an empty filter', () => {
    const filter = emptyFilter()
    const hash = encodeUrlHash(filter)
    const decoded = decodeUrlHash(hash)
    expect(decoded.query).toBe('')
    expect(decoded.tools).toEqual([])
    expect(decoded.errorsOnly).toBe(false)
    expect(decoded.since).toBeNull()
    expect(decoded.tag).toBeNull()
  })

  it('round-trips a full filter', () => {
    const filter: SearchFilter = {
      query: 'git push',
      tools: ['Bash', 'Read'],
      errorsOnly: true,
      since: '2026-04-01T00:00:00.000Z',
      tag: 'refactor',
    }
    const hash = encodeUrlHash(filter)
    const decoded = decodeUrlHash(hash)
    expect(decoded.query).toBe('git push')
    expect(decoded.tools).toEqual(['Bash', 'Read'])
    expect(decoded.errorsOnly).toBe(true)
    expect(decoded.since).toBe('2026-04-01T00:00:00.000Z')
    expect(decoded.tag).toBe('refactor')
  })

  it('round-trips errorsOnly=false without emitting err param', () => {
    const filter: SearchFilter = { ...emptyFilter(), errorsOnly: false }
    const hash = encodeUrlHash(filter)
    expect(hash).not.toContain('err=')
    const decoded = decodeUrlHash(hash)
    expect(decoded.errorsOnly).toBe(false)
  })

  it('round-trips errorsOnly=true with err=1 in hash', () => {
    const filter: SearchFilter = { ...emptyFilter(), errorsOnly: true }
    const hash = encodeUrlHash(filter)
    expect(hash).toContain('err=1')
    const decoded = decodeUrlHash(hash)
    expect(decoded.errorsOnly).toBe(true)
  })

  it('decodes an empty hash string to an empty filter', () => {
    const decoded = decodeUrlHash('')
    expect(decoded.query).toBe('')
    expect(decoded.tools).toEqual([])
    expect(decoded.errorsOnly).toBe(false)
    expect(decoded.since).toBeNull()
    expect(decoded.tag).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Performance: filterNodes on 5000 nodes must run in <500ms (MEDIUM-3 fix)
// ---------------------------------------------------------------------------
describe('performance', () => {
  it('applies filter to 5000 nodes in <500ms', () => {
    const tools = ['Read', 'Edit', 'Bash', 'Grep', 'Glob', 'Write', 'Task', 'WebFetch']
    const nodes: GraphNode[] = Array.from({ length: 5000 }, (_, i) => {
      const tool = tools[i % tools.length]
      return makeNode({
        nodeId: 'n-' + i,
        toolName: tool,
        toolInput: i % 3 === 0 ? `{"file_path":"/src/module-${i}.ts"}` : null,
        resultStatus: i % 20 === 0 ? 'error' : 'ok',
      })
    })
    const filter: SearchFilter = {
      query: 'module-100',
      tools: ['Read', 'Bash'],
      errorsOnly: false,
      since: null,
      tag: null,
    }
    const start = Date.now()
    const { matched } = filterNodes(nodes, filter)
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(500)
    expect(matched.length).toBeGreaterThanOrEqual(0)
  })
})
