/**
 * Tests for cost attribution pure helpers.
 * All tests are Node-environment only (no browser DOM).
 */
import { describe, it, expect } from 'vitest'
import {
  attributeCosts,
  buildCostSummary,
  TIMELINE_COST_JS,
  type NodeCostMap,
} from './cost-attribution.js'
import { FALLBACK_PRICING } from './cost-attribution.js'

// ---------------------------------------------------------------------------
// Test fixture builder
// ---------------------------------------------------------------------------
function makePreToolUse(overrides: Record<string, unknown> = {}) {
  return {
    ts: '2024-01-01T00:00:00.000Z',
    sessionId: 'sess1',
    projectId: 'proj1',
    cwd: '/proj',
    hookType: 'PreToolUse' as const,
    toolName: 'Bash',
    toolUseId: 'tu-1',
    uuid: 'uuid-1',
    ...overrides,
  }
}

function makePostToolUse(overrides: Record<string, unknown> = {}) {
  return {
    ts: '2024-01-01T00:00:01.000Z',
    sessionId: 'sess1',
    projectId: 'proj1',
    cwd: '/proj',
    hookType: 'PostToolUse' as const,
    toolName: 'Bash',
    toolUseId: 'tu-1',
    uuid: 'uuid-2',
    ...overrides,
  }
}

function makeStop(tokens: Record<string, number> | undefined = undefined, overrides: Record<string, unknown> = {}) {
  return {
    ts: '2024-01-01T00:00:02.000Z',
    sessionId: 'sess1',
    projectId: 'proj1',
    cwd: '/proj',
    hookType: 'Stop' as const,
    ...(tokens ? { tokens } : {}),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Test 1: Basic 3-event sequence → correct per-node cost
// ---------------------------------------------------------------------------
describe('attributeCosts', () => {
  it('attributes tokens to the preceding tool_use event in a 3-event sequence', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-1', uuid: 'node-1' }),
      makePostToolUse({ toolUseId: 'tu-1', uuid: 'node-1-post',
        tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 } }),
      makePreToolUse({ toolUseId: 'tu-2', uuid: 'node-2', ts: '2024-01-01T00:00:03.000Z' }),
    ]

    const costMap = attributeCosts(events, FALLBACK_PRICING)

    // node-1 should have cost for the 1000 input + 200 output tokens
    expect(costMap.get('tu-1')).toBeDefined()
    const cost = costMap.get('tu-1')!
    expect(cost.costUSD).toBeGreaterThan(0)
    expect(cost.tokensIn).toBe(1000)
    expect(cost.tokensOut).toBe(200)
    // node-2 has no following token event yet → cost is 0
    expect(costMap.get('tu-2')?.costUSD ?? 0).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // Test 2: Sum invariant
  // ---------------------------------------------------------------------------
  it('sum of attributed costs equals the session total cost ± 1 cent', () => {
    const input = 5000, output = 1000, cacheRead = 2000, cacheWrite = 500
    const events = [
      makePreToolUse({ toolUseId: 'tu-a', uuid: 'node-a', ts: '2024-01-01T00:00:00.000Z' }),
      makePostToolUse({
        toolUseId: 'tu-a', uuid: 'node-a-post', ts: '2024-01-01T00:00:01.000Z',
        tokens: { input, output, cacheRead, cacheWrite },
      }),
      makeStop(undefined, { ts: '2024-01-01T00:00:10.000Z' }),
    ]

    const costMap = attributeCosts(events, FALLBACK_PRICING)

    let sumUSD = 0
    for (const [, v] of costMap) sumUSD += v.costUSD

    // Compute expected total via the default model pricing (claude-sonnet-4-6)
    const pricing = FALLBACK_PRICING['claude-sonnet-4-6']!
    const expectedTotal =
      input * pricing.inputCostPerToken +
      output * pricing.outputCostPerToken +
      cacheRead * pricing.cacheReadCostPerToken +
      cacheWrite * pricing.cacheWriteCostPerToken

    expect(Math.abs(sumUSD - expectedTotal)).toBeLessThan(0.01)
  })

  // ---------------------------------------------------------------------------
  // Test 3: Zero-cost edge case
  // ---------------------------------------------------------------------------
  it('events with no token data get 0 cost', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-notoken', uuid: 'n1' }),
    ]
    const costMap = attributeCosts(events, FALLBACK_PRICING)
    // No PostToolUse or Stop with tokens follows — should be 0
    expect(costMap.get('tu-notoken')?.costUSD ?? 0).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // Test 4: Cache-read-only tokens still attributes correctly
  // ---------------------------------------------------------------------------
  it('attributes cost correctly when only cache_read tokens are present', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-cache', uuid: 'n-cache' }),
      makePostToolUse({
        toolUseId: 'tu-cache', uuid: 'n-cache-post',
        tokens: { input: 0, output: 0, cacheRead: 10000, cacheWrite: 0 },
      }),
    ]
    const costMap = attributeCosts(events, FALLBACK_PRICING)
    const entry = costMap.get('tu-cache')
    expect(entry).toBeDefined()
    expect(entry!.cacheRead).toBe(10000)
    // cacheRead has non-zero cost
    const pricing = FALLBACK_PRICING['claude-sonnet-4-6']!
    const expected = 10000 * pricing.cacheReadCostPerToken
    expect(Math.abs(entry!.costUSD - expected)).toBeLessThan(1e-9)
  })

  // ---------------------------------------------------------------------------
  // Test 5: Empty events array → empty cost map (no crash)
  // ---------------------------------------------------------------------------
  it('returns empty map for empty events array', () => {
    const costMap = attributeCosts([], FALLBACK_PRICING)
    expect(costMap.size).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // Test 6: Known model pricing applied correctly
  // ---------------------------------------------------------------------------
  it('uses the correct pricing for a known model', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-m1', uuid: 'n-m1', model: 'claude-opus-4-5' }),
      makePostToolUse({
        toolUseId: 'tu-m1', uuid: 'n-m1-post',
        tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
        model: 'claude-opus-4-5',
      }),
    ]
    const costMap = attributeCosts(events, FALLBACK_PRICING)
    const entry = costMap.get('tu-m1')
    expect(entry).toBeDefined()
    const opusPricing = FALLBACK_PRICING['claude-opus-4-5']!
    const expected =
      1000 * opusPricing.inputCostPerToken +
      100 * opusPricing.outputCostPerToken
    expect(Math.abs(entry!.costUSD - expected)).toBeLessThan(1e-9)
  })

  // ---------------------------------------------------------------------------
  // Test 7: Graceful fallback for unknown model uses claude-sonnet-4-6 pricing
  // ---------------------------------------------------------------------------
  it('falls back to default pricing for unknown model (claude-sonnet-4-6)', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-unk', uuid: 'n-unk', model: 'nonexistent-model-xyz' }),
      makePostToolUse({
        toolUseId: 'tu-unk', uuid: 'n-unk-post',
        tokens: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0 },
        model: 'nonexistent-model-xyz',
      }),
    ]
    const costMap = attributeCosts(events, FALLBACK_PRICING)
    const entry = costMap.get('tu-unk')
    // Fallback uses claude-sonnet-4-6 pricing — positive token count means cost > 0
    expect(entry).toBeDefined()
    expect(entry!.costUSD).toBeGreaterThan(0)
  })

  // ---------------------------------------------------------------------------
  // Test 8b: session-root fallback — PostToolUse with no preceding PreToolUse
  // ---------------------------------------------------------------------------
  it('attributes tokens to session-root when no preceding PreToolUse exists', () => {
    // Only a PostToolUse with tokens and no prior PreToolUse in the same session
    const events = [
      makePostToolUse({
        toolUseId: 'tu-orphan', uuid: 'n-orphan',
        ts: '2024-01-01T00:00:01.000Z',
        tokens: { input: 800, output: 120, cacheRead: 0, cacheWrite: 0 },
        sessionId: 'sess-noroot',
        projectId: 'proj1',
        cwd: '/proj',
      }),
    ]
    const costMap = attributeCosts(events, FALLBACK_PRICING)
    // No PreToolUse in the session → attributed to 'session-root' sentinel
    const rootEntry = costMap.get('session-root')
    expect(rootEntry).toBeDefined()
    expect(rootEntry!.costUSD).toBeGreaterThan(0)
    expect(rootEntry!.tokensIn).toBe(800)
    expect(rootEntry!.tokensOut).toBe(120)
  })

  // ---------------------------------------------------------------------------
  // Test 8: Multiple tool_use events in same session
  // ---------------------------------------------------------------------------
  it('correctly distributes costs across multiple tool_use events', () => {
    const events = [
      makePreToolUse({ toolUseId: 'tu-x', uuid: 'n-x', ts: '2024-01-01T00:00:00.000Z' }),
      makePostToolUse({
        toolUseId: 'tu-x', uuid: 'n-x-post', ts: '2024-01-01T00:00:01.000Z',
        tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
      }),
      makePreToolUse({ toolUseId: 'tu-y', uuid: 'n-y', ts: '2024-01-01T00:00:02.000Z' }),
      makePostToolUse({
        toolUseId: 'tu-y', uuid: 'n-y-post', ts: '2024-01-01T00:00:03.000Z',
        tokens: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0 },
      }),
    ]
    const costMap = attributeCosts(events, FALLBACK_PRICING)
    const costX = costMap.get('tu-x')!
    const costY = costMap.get('tu-y')!
    expect(costX.tokensIn).toBe(1000)
    expect(costY.tokensIn).toBe(500)
    // x should cost more than y (more tokens)
    expect(costX.costUSD).toBeGreaterThan(costY.costUSD)
  })
})

// ---------------------------------------------------------------------------
// Test 9: buildCostSummary returns top-N sorted by cost
// ---------------------------------------------------------------------------
describe('buildCostSummary', () => {
  it('returns nodes sorted by descending cost', () => {
    const costMap: NodeCostMap = new Map([
      ['tu-low',  { toolUseId: 'tu-low',  costUSD: 0.001, tokensIn: 100, tokensOut: 10, cacheRead: 0, cacheWrite: 0, model: '' }],
      ['tu-high', { toolUseId: 'tu-high', costUSD: 0.050, tokensIn: 5000, tokensOut: 500, cacheRead: 0, cacheWrite: 0, model: '' }],
      ['tu-mid',  { toolUseId: 'tu-mid',  costUSD: 0.010, tokensIn: 1000, tokensOut: 100, cacheRead: 0, cacheWrite: 0, model: '' }],
    ])

    const summary = buildCostSummary(costMap, 10)
    expect(summary[0].toolUseId).toBe('tu-high')
    expect(summary[1].toolUseId).toBe('tu-mid')
    expect(summary[2].toolUseId).toBe('tu-low')
  })

  it('limits to top-N', () => {
    const costMap: NodeCostMap = new Map(
      Array.from({ length: 15 }, (_, i) => [
        `tu-${i}`,
        { toolUseId: `tu-${i}`, costUSD: i * 0.01, tokensIn: i * 100, tokensOut: 0, cacheRead: 0, cacheWrite: 0, model: '' },
      ])
    )
    const summary = buildCostSummary(costMap, 10)
    expect(summary).toHaveLength(10)
    // First entry should be the highest cost (index 14)
    expect(summary[0].costUSD).toBe(0.14)
  })
})

// ---------------------------------------------------------------------------
// REM-FIX #2 — HIGH-A, HIGH-B, MEDIUM-A: browser IIFE string correctness
// ---------------------------------------------------------------------------
// These tests inspect the TIMELINE_COST_JS and TIMELINE_CONTROLS_JS string
// content to assert that the correct patterns are in place. The browser IIFE
// runs in the DOM, not Node, so we use string pattern assertions.

import { TIMELINE_CONTROLS_JS } from './web-js-timeline-controls.js'

describe('TIMELINE_COST_JS browser IIFE — REM-FIX #2 string contracts', () => {
  // HIGH-A: setCostOverlayMode must call updateCostToggleLabel unconditionally
  it('setCostOverlayMode calls updateCostToggleLabel() (HIGH-A)', () => {
    // The fix: updateCostToggleLabel() must appear INSIDE setCostOverlayMode body,
    // not only in cycleCostMode.
    // Extract the function body between "function setCostOverlayMode" and the
    // closing brace of that function (before "function cycleCostMode").
    const start = TIMELINE_COST_JS.indexOf('function setCostOverlayMode')
    const end = TIMELINE_COST_JS.indexOf('function cycleCostMode')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = TIMELINE_COST_JS.slice(start, end)
    expect(body).toContain('updateCostToggleLabel()')
  })

  // HIGH-B: loadCostData catch body must call setCostOverlayMode('off') not manual resets
  it('loadCostData catch body calls setCostOverlayMode(\'off\') (HIGH-B)', () => {
    // Extract the catch body of loadCostData
    const catchIdx = TIMELINE_COST_JS.indexOf('.catch((e) =>')
    expect(catchIdx).toBeGreaterThan(-1)
    // Find the closing brace of the catch block — take a reasonable window
    const catchWindow = TIMELINE_COST_JS.slice(catchIdx, catchIdx + 300)
    expect(catchWindow).toContain("setCostOverlayMode('off')")
    // Confirm the catch body does NOT manually reset COST_MAP (the manual reset was replaced)
    expect(catchWindow).not.toContain('COST_MAP = new Map()')
  })
})

describe('TIMELINE_CONTROLS_JS browser IIFE — REM-FIX #2 string contracts', () => {
  // MEDIUM-A: setCostOverlayMode('off') in the session-switch block must be
  // guarded by wasInitialized (only fire on real session switches, not first load)
  it('session-switch block guards setCostOverlayMode with wasInitialized check (MEDIUM-A)', () => {
    expect(TIMELINE_CONTROLS_JS).toContain('wasInitialized')
    // The guard: wasInitialized must be declared from WIRED_FOR_SESSION !== null
    const guardIdx = TIMELINE_CONTROLS_JS.indexOf('wasInitialized')
    expect(guardIdx).toBeGreaterThan(-1)
    const window200 = TIMELINE_CONTROLS_JS.slice(guardIdx, guardIdx + 200)
    expect(window200).toContain('WIRED_FOR_SESSION !== null')
    // setCostOverlayMode must only be called under the wasInitialized guard
    const costCallIdx = TIMELINE_CONTROLS_JS.indexOf('wasInitialized && typeof setCostOverlayMode')
    expect(costCallIdx).toBeGreaterThan(-1)
  })
})

// ---------------------------------------------------------------------------
// REM-FIX #2 — MEDIUM-B: cost-payload found field uses nodeMap.size
// The contract is that /api/cost.json uses `nodeMap.size > 0` (not
// `events.length > 0`) to compute `found`. Phase B moved this logic out of
// server.ts and into server-cost.ts (`buildCostPayload`); the contract is
// unchanged, but the assertion now scans the helper file instead.
// ---------------------------------------------------------------------------
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { resolve, dirname } from 'path'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const costPayloadSrc = readFileSync(resolve(__dirname, '../../src/timeline/server-cost.ts'), 'utf8')

describe('buildCostPayload found field — REM-FIX #2 MEDIUM-B', () => {
  it('uses costMap.size > 0 (not events.length > 0) to compute found', () => {
    // Must NOT use events.length > 0 for found
    expect(costPayloadSrc).not.toMatch(/found\s*=\s*events\.length\s*>\s*0/)
    // Must use costMap.size > 0 (post-refactor name)
    expect(costPayloadSrc).toMatch(/found\s*=\s*(costMap|nodeMap)\.size\s*>\s*0/)
  })
})
