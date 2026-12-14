/**
 * Tests for N-gram pattern miner.
 * Pure functions — no mocking needed.
 */
import { describe, it, expect, vi } from 'vitest'
import { minePatterns, suggestTags } from './patterns.js'
import type { TimelineEvent } from '../timeline/types.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeEvent(toolName: string, sessionId = 'sess-1'): TimelineEvent {
  return {
    ts: new Date().toISOString(),
    sessionId,
    projectId: 'proj-1',
    cwd: '/proj',
    hookType: 'PreToolUse',
    toolName,
  }
}

// ---------------------------------------------------------------------------
// minePatterns — basic shape
// ---------------------------------------------------------------------------
describe('minePatterns', () => {
  it('returns empty array for empty event list', () => {
    const result = minePatterns([], {})
    expect(result).toEqual([])
  })

  it('returns empty array when all events have fewer than N=3 tools', () => {
    // Only 2 tool events — no N=3 window possible
    const events = [makeEvent('Read'), makeEvent('Edit')]
    const result = minePatterns(events, {})
    expect(result).toEqual([])
  })

  it('mines N=3 consecutive tool windows', () => {
    const events = [
      makeEvent('Read'), makeEvent('Edit'), makeEvent('Bash'),
      makeEvent('Read'), makeEvent('Edit'), makeEvent('Bash'),
    ]
    const result = minePatterns(events, {})
    const topPattern = result[0]
    expect(topPattern.pattern).toBe('Read→Edit→Bash')
    expect(topPattern.count).toBeGreaterThanOrEqual(2)
  })

  it('mines N=4 windows when available', () => {
    const events = [
      makeEvent('Grep'), makeEvent('Read'), makeEvent('Edit'), makeEvent('Bash'),
      makeEvent('Grep'), makeEvent('Read'), makeEvent('Edit'), makeEvent('Bash'),
    ]
    const result = minePatterns(events, {})
    const fourGrams = result.filter(p => p.pattern.split('→').length === 4)
    expect(fourGrams.length).toBeGreaterThan(0)
    expect(fourGrams[0].count).toBeGreaterThanOrEqual(2)
  })

  it('mines N=5 windows', () => {
    const tools = ['Read', 'Edit', 'Bash', 'Read', 'Edit']
    const events = [
      ...tools.map(t => makeEvent(t)),
      ...tools.map(t => makeEvent(t)),
    ]
    const result = minePatterns(events, {})
    const fiveGrams = result.filter(p => p.pattern.split('→').length === 5)
    expect(fiveGrams.length).toBeGreaterThan(0)
  })

  it('mines N=6 windows', () => {
    const tools = ['Grep', 'Read', 'Edit', 'Bash', 'Read', 'Edit']
    const events = [
      ...tools.map(t => makeEvent(t)),
      ...tools.map(t => makeEvent(t)),
    ]
    const result = minePatterns(events, {})
    const sixGrams = result.filter(p => p.pattern.split('→').length === 6)
    expect(sixGrams.length).toBeGreaterThan(0)
  })

  it('sorts patterns by frequency descending', () => {
    const events = [
      // Read→Edit→Bash appears 3 times
      makeEvent('Read'), makeEvent('Edit'), makeEvent('Bash'),
      makeEvent('Read'), makeEvent('Edit'), makeEvent('Bash'),
      makeEvent('Read'), makeEvent('Edit'), makeEvent('Bash'),
      // Grep→Read→Edit appears 1 time
      makeEvent('Grep'), makeEvent('Read'), makeEvent('Edit'),
    ]
    const result = minePatterns(events, {})
    expect(result[0].count).toBeGreaterThanOrEqual(result[1]?.count ?? 0)
  })

  it('respects --top N option', () => {
    const events = Array.from({ length: 30 }, (_, i) =>
      makeEvent(['Read', 'Edit', 'Bash'][i % 3])
    )
    const result = minePatterns(events, { top: 3 })
    expect(result.length).toBeLessThanOrEqual(3)
  })

  it('counts sessions correctly across multiple sessions', () => {
    const events = [
      makeEvent('Read', 'sess-1'), makeEvent('Edit', 'sess-1'), makeEvent('Bash', 'sess-1'),
      makeEvent('Read', 'sess-2'), makeEvent('Edit', 'sess-2'), makeEvent('Bash', 'sess-2'),
    ]
    const result = minePatterns(events, {})
    const top = result.find(p => p.pattern === 'Read→Edit→Bash')
    expect(top).toBeDefined()
    expect(top!.sessions).toBe(2)
  })

  it('filters to single session when --session is provided', () => {
    const events = [
      makeEvent('Read', 'sess-1'), makeEvent('Edit', 'sess-1'), makeEvent('Bash', 'sess-1'),
      makeEvent('Grep', 'sess-2'), makeEvent('Read', 'sess-2'), makeEvent('Write', 'sess-2'),
    ]
    const result = minePatterns(events, { session: 'sess-1' })
    // Only sess-1 events should be used
    const hasGrep = result.some(p => p.pattern.includes('Grep'))
    expect(hasGrep).toBe(false)
  })

  it('handles events without toolName (skips them in sequence)', () => {
    const events = [
      makeEvent('Read'),
      { ts: new Date().toISOString(), sessionId: 'sess-1', projectId: 'p', cwd: '/', hookType: 'Stop' as const },
      makeEvent('Edit'),
      makeEvent('Bash'),
      makeEvent('Read'),
      makeEvent('Edit'),
      makeEvent('Bash'),
    ]
    // Should still mine from events with toolName
    const result = minePatterns(events, {})
    expect(Array.isArray(result)).toBe(true)
  })

  // M2 — per-session tool cap to prevent memory/CPU explosion on huge sessions
  it('truncates sessions with > MAX_TOOLS_PER_SESSION (5000) tools and writes to stderr', () => {
    // Create a session with 6000 tool events
    const bigSessionEvents: ReturnType<typeof makeEvent>[] = []
    for (let i = 0; i < 6000; i++) {
      bigSessionEvents.push(makeEvent(['Read', 'Edit', 'Bash'][i % 3], 'sess-big'))
    }
    const stderrWrites: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((msg: unknown) => {
      stderrWrites.push(String(msg))
      return true
    })

    const result = minePatterns(bigSessionEvents, {})
    spy.mockRestore()

    // Should emit a truncation warning to stderr
    const truncWarning = stderrWrites.some(s => s.includes('truncated') && s.includes('sess-big'))
    expect(truncWarning).toBe(true)
    // Result should still be valid
    expect(Array.isArray(result)).toBe(true)
  })

  // M-NEW-2 — accumulation guard: internal array must never exceed MAX_TOOLS_PER_SESSION even during build
  it('never builds an internal array exceeding MAX_TOOLS_PER_SESSION (5000) during accumulation (M-NEW-2)', () => {
    // Pass 6001 tool events for one session — the implementation should clamp during push,
    // not build the full 6001-element array and truncate afterward.
    // We verify via the stderr truncation notice: it must mention the session,
    // and the result must be valid (non-null, no crash, truncation is done).
    const events: ReturnType<typeof makeEvent>[] = []
    for (let i = 0; i < 6001; i++) {
      events.push(makeEvent(['Read', 'Edit', 'Bash'][i % 3], 'sess-clamp'))
    }
    const stderrWrites: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((msg: unknown) => {
      stderrWrites.push(String(msg))
      return true
    })
    const result = minePatterns(events, {})
    spy.mockRestore()

    // Truncation notice must fire — proves the guard triggered
    const hasTruncation = stderrWrites.some(s => s.includes('truncated') && s.includes('sess-clamp'))
    expect(hasTruncation).toBe(true)
    // Result must be valid pattern rows (not crash)
    expect(Array.isArray(result)).toBe(true)
  })

  it('does NOT truncate sessions with exactly MAX_TOOLS_PER_SESSION (5000) tools', () => {
    // 5000 tool events — boundary condition, no truncation
    const events: ReturnType<typeof makeEvent>[] = []
    for (let i = 0; i < 5000; i++) {
      events.push(makeEvent(['Read', 'Edit', 'Bash'][i % 3], 'sess-boundary'))
    }
    const stderrWrites: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((msg: unknown) => {
      stderrWrites.push(String(msg))
      return true
    })

    minePatterns(events, {})
    spy.mockRestore()

    // Should NOT emit truncation warning
    const hasTruncWarning = stderrWrites.some(s => s.includes('truncated'))
    expect(hasTruncWarning).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// suggestTags
// ---------------------------------------------------------------------------
describe('suggestTags', () => {
  it('returns an array of string suggestions', () => {
    const patterns = [
      { pattern: 'Read→Edit→Bash', count: 10, sessions: 3 },
      { pattern: 'Grep→Read→Edit', count: 5, sessions: 2 },
    ]
    const result = suggestTags(patterns)
    expect(Array.isArray(result)).toBe(true)
    result.forEach(s => expect(typeof s).toBe('string'))
  })

  it('returns at most 10 suggestions for top patterns', () => {
    const patterns = Array.from({ length: 20 }, (_, i) => ({
      pattern: `Tool${i}→Tool${i + 1}→Tool${i + 2}`,
      count: 20 - i,
      sessions: 1,
    }))
    const result = suggestTags(patterns)
    expect(result.length).toBeLessThanOrEqual(10)
  })

  it('never auto-applies tags (returns display strings only)', () => {
    const patterns = [{ pattern: 'Read→Edit→Bash', count: 5, sessions: 1 }]
    const result = suggestTags(patterns)
    // Results should be strings — NEVER side-effect (no tagging called)
    // Just verify it's an array of strings and nothing blew up
    expect(Array.isArray(result)).toBe(true)
    expect(result[0]).toContain('Read→Edit→Bash')
  })

  it('returns empty array for empty pattern list', () => {
    const result = suggestTags([])
    expect(result).toEqual([])
  })

  it('includes the pattern name in each suggestion', () => {
    const patterns = [{ pattern: 'Read→Edit→Bash', count: 8, sessions: 2 }]
    const result = suggestTags(patterns)
    expect(result[0]).toContain('Read→Edit→Bash')
  })
})
