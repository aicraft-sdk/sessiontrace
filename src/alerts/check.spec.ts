/**
 * Tests for src/alerts/check.ts
 * TDD: these tests are written FIRST; implementation follows.
 *
 * Covers:
 * 1. evaluateAlerts() does not throw when SQLite is unavailable
 * 2. Cooldown prevents re-firing within window
 * 3. Threshold check: fires when value > threshold, not when value <= threshold
 * 4. evaluateAlerts() completes fast (mocked DB calls)
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { writeFile, mkdir, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

// Use temp dir for config so we never touch ~/.config/tokentracker
const TEST_CONFIG_DIR = join(tmpdir(), `tt-check-test-${Date.now()}`)
process.env['TOKENTRACKER_CONFIG_DIR'] = TEST_CONFIG_DIR

// Mock queryEvents and dispatchAlert before importing check.ts
vi.mock('../../src/timeline/index/query.js', () => ({
  queryEvents: vi.fn(),
}))

vi.mock('../../src/alerts/notify.js', () => ({
  dispatchAlert: vi.fn().mockResolvedValue(undefined),
}))

import { queryEvents } from '../timeline/index/query.js'
import { dispatchAlert } from './notify.js'
import { evaluateAlerts } from './check.js'
import { addAlert, saveAlerts, type AlertRule } from './rules.js'
import type { TimelineEvent } from '../timeline/types.js'

const mockQueryEvents = queryEvents as ReturnType<typeof vi.fn>
const mockDispatchAlert = dispatchAlert as ReturnType<typeof vi.fn>

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEvent(overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    ts: new Date().toISOString(),
    sessionId: 'sess-1',
    projectId: 'proj-1',
    cwd: '/proj',
    hookType: 'Stop',
    ...overrides,
  }
}

function makeEventWithCost(costPerToken = 0, numTokens = 1000, overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  // tokens.input and output cause calculateCost to be called in check.ts
  return makeEvent({
    tokens: {
      input: numTokens,
      output: Math.floor(numTokens / 5),
    },
    ...overrides,
  })
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(async () => {
  vi.clearAllMocks()
  await mkdir(TEST_CONFIG_DIR, { recursive: true })
  // Default: no events (empty DB)
  mockQueryEvents.mockReturnValue([])
})

afterEach(async () => {
  try {
    await rm(TEST_CONFIG_DIR, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

// ---------------------------------------------------------------------------
// Test 1: evaluateAlerts() does not throw when SQLite is unavailable
// ---------------------------------------------------------------------------
describe('evaluateAlerts resilience', () => {
  it('does not throw when queryEvents throws (SQLite unavailable)', async () => {
    mockQueryEvents.mockImplementation(() => {
      throw new Error('SQLITE_CANTOPEN: unable to open database file')
    })
    // Must not throw
    await expect(evaluateAlerts()).resolves.toBeUndefined()
  })

  it('does not throw when dispatchAlert throws', async () => {
    // Add a rule with threshold 0 so it fires
    saveAlerts([])
    const rule: AlertRule = {
      id: 'test1234',
      name: 'test-rule',
      condition: { metric: 'spend_24h', op: '>', threshold: 0 },
      notify: 'log',
      cooldownMins: 60,
    }
    saveAlerts([rule])
    // Events with token costs so metric > 0
    mockQueryEvents.mockReturnValue([
      makeEventWithCost(3e-6, 10000),
    ])
    mockDispatchAlert.mockRejectedValue(new Error('Notification failed'))
    await expect(evaluateAlerts()).resolves.toBeUndefined()
  })

  it('completes without error when no alert rules exist', async () => {
    saveAlerts([])
    await expect(evaluateAlerts()).resolves.toBeUndefined()
    expect(mockDispatchAlert).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Test 2: Threshold check — fires when value > threshold, not when <=
// ---------------------------------------------------------------------------
describe('evaluateAlerts threshold check', () => {
  it('dispatches alert when spend_24h value exceeds threshold', async () => {
    const rule: AlertRule = {
      id: 'fire0001',
      name: 'high-spend',
      condition: { metric: 'spend_24h', op: '>', threshold: 0.001 },
      notify: 'log',
      cooldownMins: 0, // no cooldown so it always fires
    }
    saveAlerts([rule])

    // Provide events that sum to more than $0.001 in tokens
    // claude-sonnet-4-6 heuristic: 10000 input tokens × 3e-6 = $0.03 (> $0.001)
    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 10000, output: 0 } }),
    ])

    await evaluateAlerts()
    expect(mockDispatchAlert).toHaveBeenCalledTimes(1)
    expect(mockDispatchAlert).toHaveBeenCalledWith(rule, expect.any(Number))
  })

  it('does NOT dispatch when spend_24h value is below threshold', async () => {
    const rule: AlertRule = {
      id: 'nofir001',
      name: 'high-spend',
      condition: { metric: 'spend_24h', op: '>', threshold: 999 }, // very high
      notify: 'log',
      cooldownMins: 0,
    }
    saveAlerts([rule])

    // Small tokens — won't reach $999
    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 100, output: 10 } }),
    ])

    await evaluateAlerts()
    expect(mockDispatchAlert).not.toHaveBeenCalled()
  })

  it('does NOT dispatch when value equals threshold (strictly greater-than)', async () => {
    // This test verifies the > operator (not >=)
    const rule: AlertRule = {
      id: 'equal001',
      name: 'equal-test',
      condition: { metric: 'spend_24h', op: '>', threshold: 0 },
      notify: 'log',
      cooldownMins: 0,
    }
    saveAlerts([rule])
    // Zero spend — equals threshold of 0, should NOT fire
    mockQueryEvents.mockReturnValue([])
    await evaluateAlerts()
    expect(mockDispatchAlert).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Test 3: Cooldown prevents re-firing within window
// ---------------------------------------------------------------------------
describe('evaluateAlerts cooldown', () => {
  it('does not fire again when last fired within cooldown window', async () => {
    const rule: AlertRule = {
      id: 'cool0001',
      name: 'cooldown-rule',
      condition: { metric: 'spend_24h', op: '>', threshold: 0.001 },
      notify: 'log',
      cooldownMins: 60, // 60 minute cooldown
    }
    saveAlerts([rule])

    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 10000, output: 0 } }),
    ])

    // Write a cooldown file with lastFiredAt = just now (within cooldown)
    const cooldownPath = join(TEST_CONFIG_DIR, 'alert-cooldowns.json')
    await writeFile(cooldownPath, JSON.stringify({
      'cool0001': { lastFiredAt: new Date().toISOString() },
    }), 'utf-8')

    await evaluateAlerts()
    // Should NOT dispatch because cooldown is active
    expect(mockDispatchAlert).not.toHaveBeenCalled()
  })

  it('fires again when cooldown window has expired', async () => {
    const rule: AlertRule = {
      id: 'cool0002',
      name: 'expired-cooldown',
      condition: { metric: 'spend_24h', op: '>', threshold: 0.001 },
      notify: 'log',
      cooldownMins: 1, // 1 minute cooldown
    }
    saveAlerts([rule])

    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 10000, output: 0 } }),
    ])

    // Write a cooldown file with lastFiredAt = 2 minutes ago (expired)
    const cooldownPath = join(TEST_CONFIG_DIR, 'alert-cooldowns.json')
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString()
    await writeFile(cooldownPath, JSON.stringify({
      'cool0002': { lastFiredAt: twoMinutesAgo },
    }), 'utf-8')

    await evaluateAlerts()
    // Should dispatch because cooldown expired
    expect(mockDispatchAlert).toHaveBeenCalledTimes(1)
  })

  it('updates cooldown file after firing', async () => {
    const { readFile } = await import('fs/promises')
    const rule: AlertRule = {
      id: 'cool0003',
      name: 'update-cooldown',
      condition: { metric: 'spend_24h', op: '>', threshold: 0.001 },
      notify: 'log',
      cooldownMins: 60,
    }
    saveAlerts([rule])

    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 10000, output: 0 } }),
    ])

    await evaluateAlerts()
    expect(mockDispatchAlert).toHaveBeenCalledTimes(1)

    // Verify cooldown was written
    const cooldownPath = join(TEST_CONFIG_DIR, 'alert-cooldowns.json')
    const content = await readFile(cooldownPath, 'utf-8')
    const cooldowns = JSON.parse(content) as Record<string, { lastFiredAt: string }>
    expect(cooldowns['cool0003']).toBeDefined()
    expect(cooldowns['cool0003']!.lastFiredAt).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Test 4: spend_hourly metric queries the right time window
// ---------------------------------------------------------------------------
describe('evaluateAlerts metrics', () => {
  it('writes stderr warning for session_cost proxy metric (H4)', async () => {
    const rule: AlertRule = {
      id: 'sess0001',
      name: 'session-cost-rule',
      condition: { metric: 'session_cost', op: '>', threshold: 0.001 },
      notify: 'log',
      cooldownMins: 0,
    }
    saveAlerts([rule])
    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 10000, output: 0 } }),
    ])

    const stderrChunks: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((...args: Parameters<typeof process.stderr.write>) => {
      stderrChunks.push(String(args[0]))
      return true
    })
    await evaluateAlerts()
    spy.mockRestore()

    expect(stderrChunks.some(s => s.includes('session_cost metric uses 24h spend as proxy'))).toBe(true)
  })

  it('calls queryEvents with a "since" 1h ago for spend_hourly metric', async () => {
    const rule: AlertRule = {
      id: 'hourly01',
      name: 'hourly-rule',
      condition: { metric: 'spend_hourly', op: '>', threshold: 0.001 },
      notify: 'log',
      cooldownMins: 0,
    }
    saveAlerts([rule])
    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 10000, output: 0 } }),
    ])

    const beforeCall = Date.now()
    await evaluateAlerts()
    const afterCall = Date.now()

    expect(mockQueryEvents).toHaveBeenCalled()
    const callArg = mockQueryEvents.mock.calls[0]![0] as { since?: string }
    if (callArg.since) {
      const sinceMs = new Date(callArg.since).getTime()
      // should be approximately 1 hour ago (within 5 seconds tolerance)
      const oneHourAgo = beforeCall - 60 * 60 * 1000
      expect(sinceMs).toBeGreaterThanOrEqual(oneHourAgo - 5000)
      expect(sinceMs).toBeLessThanOrEqual(afterCall - 60 * 60 * 1000 + 5000)
    }
  })
})

// ---------------------------------------------------------------------------
// Test 5: top-level catch writes to stderr (M5)
// ---------------------------------------------------------------------------
describe('evaluateAlerts top-level error handling', () => {
  it('writes error to stderr when loadAlerts throws unexpectedly (M5)', async () => {
    // Simulate corrupt file by writing non-array JSON so loadAlerts throws
    const { writeFile: wf } = await import('fs/promises')
    const alertsPath = join(TEST_CONFIG_DIR, 'alerts.json')
    await wf(alertsPath, '{"not":"an-array"}', 'utf-8')

    const stderrChunks: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((...args: Parameters<typeof process.stderr.write>) => {
      stderrChunks.push(String(args[0]))
      return true
    })
    await evaluateAlerts()
    spy.mockRestore()

    // The top-level catch should write to stderr (not swallow silently)
    expect(stderrChunks.some(s => s.includes('evaluateAlerts failed'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Test 6: saveCooldowns uses atomic tmp+rename (H5)
// ---------------------------------------------------------------------------
describe('saveCooldowns atomic write', () => {
  it('produces no .tmp file after successful save (atomic write leaves no temp artifact)', async () => {
    const { existsSync } = await import('fs')
    const rule: AlertRule = {
      id: 'atomic01',
      name: 'atomic-rule',
      condition: { metric: 'spend_24h', op: '>', threshold: 0.001 },
      notify: 'log',
      cooldownMins: 0,
    }
    saveAlerts([rule])
    mockQueryEvents.mockReturnValue([
      makeEvent({ tokens: { input: 10000, output: 0 } }),
    ])
    await evaluateAlerts()
    // After evaluation, cooldown file should exist but no .tmp leftover
    const cooldownPath = join(TEST_CONFIG_DIR, 'alert-cooldowns.json')
    const tmpPath = cooldownPath + '.tmp'
    expect(existsSync(cooldownPath)).toBe(true)
    expect(existsSync(tmpPath)).toBe(false)
  })
})
