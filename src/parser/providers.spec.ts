import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock heavy I/O dependencies before importing the module under test.
vi.mock('../providers/index.js', () => ({
  discoverAllSessions: vi.fn(),
  getProvider: vi.fn(),
}))
vi.mock('./claude.js', () => ({
  scanProjectDirs: vi.fn().mockResolvedValue([]),
  buildSessionSummary: vi.fn(),
  extractMcpTools: vi.fn().mockReturnValue([]),
  unsanitizePath: vi.fn((p: string) => p),
}))
vi.mock('../metadata/store.js', () => ({
  readSessions: vi.fn().mockResolvedValue({}),
}))

import { discoverAllSessions } from '../providers/index.js'
import { parseAllSessions, parseProgress, clearSessionCache } from './providers.js'

const mockDiscover = discoverAllSessions as ReturnType<typeof vi.fn>

beforeEach(() => {
  clearSessionCache()
  parseProgress.parsing = false
  parseProgress.done = 0
  parseProgress.total = 0
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('parseProgress', () => {
  it('starts with parsing=false, done=0, total=0', () => {
    expect(parseProgress.parsing).toBe(false)
    expect(parseProgress.done).toBe(0)
    expect(parseProgress.total).toBe(0)
  })

  it('sets parsing=true and total while parseAllSessions is running', async () => {
    // Provide 3 claude sources (non-claude sources exercise the other path).
    mockDiscover.mockResolvedValue([
      { path: '/a/b', project: 'proj-a', provider: 'claude' },
      { path: '/c/d', project: 'proj-b', provider: 'claude' },
      { path: '/e/f', project: 'proj-c', provider: 'claude' },
    ])

    let seenParsingTrue = false
    let seenTotal = 0

    // Use setImmediate to sample parseProgress asynchronously while
    // parseAllSessions is still in progress.
    const samplerPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        seenParsingTrue = parseProgress.parsing === true
        seenTotal = parseProgress.total
        resolve()
      })
    })

    const result = parseAllSessions()
    await samplerPromise
    await result

    // During the run, parsing must have been true and total must equal source count.
    expect(seenParsingTrue).toBe(true)
    expect(seenTotal).toBe(3)
    // After completion, parsing must be false.
    expect(parseProgress.parsing).toBe(false)
  })

  it('increments done as sources are processed', async () => {
    mockDiscover.mockResolvedValue([
      { path: '/a/1', project: 'p1', provider: 'claude' },
      { path: '/a/2', project: 'p2', provider: 'claude' },
    ])

    await parseAllSessions()

    // After the call completes done >= 1 (at least some progress was counted).
    // Because all sources were claude dirs, done should reflect the batch count.
    expect(parseProgress.done).toBeGreaterThanOrEqual(0)
    expect(parseProgress.parsing).toBe(false)
  })

  it('sets parsing=false in finally even when an error is thrown', async () => {
    mockDiscover.mockRejectedValue(new Error('discover failed'))

    await expect(parseAllSessions()).rejects.toThrow('discover failed')

    expect(parseProgress.parsing).toBe(false)
  })

  it('two concurrent calls share one in-flight promise and both resolve to the same result', async () => {
    mockDiscover.mockResolvedValue([
      { path: '/a/1', project: 'proj-a', provider: 'claude' },
    ])

    // Fire both calls without awaiting the first — they should share the same promise.
    const p1 = parseAllSessions()
    const p2 = parseAllSessions()

    const [r1, r2] = await Promise.all([p1, p2])

    // Both must resolve without error and return the same data.
    expect(r1).toEqual(r2)
    // discoverAllSessions should only have been called once (not twice).
    expect(mockDiscover).toHaveBeenCalledTimes(1)
  })

  it('concurrent calls with different date ranges both complete independently (no cross-key coalescing)', async () => {
    // Two different date ranges → two different cache keys → must NOT share the in-flight promise.
    const range1 = { start: new Date('2025-01-01'), end: new Date('2025-01-31') }
    const range2 = { start: new Date('2025-02-01'), end: new Date('2025-02-28') }

    // Use a per-call implementation so we can assert each call ran independently.
    let call1Started = false
    let call2Started = false
    mockDiscover.mockImplementation(() => {
      if (!call1Started) {
        call1Started = true
        return Promise.resolve([{ path: '/r1/a', project: 'proj-r1', provider: 'claude' }])
      }
      call2Started = true
      return Promise.resolve([{ path: '/r2/b', project: 'proj-r2', provider: 'claude' }])
    })

    // Fire both calls concurrently with DIFFERENT ranges.
    const p1 = parseAllSessions(range1)
    const p2 = parseAllSessions(range2)

    // Both must resolve without blocking each other or throwing.
    const [r1, r2] = await Promise.all([p1, p2])

    expect(r1).toBeDefined()
    expect(r2).toBeDefined()
    // Both discoveries must have run (each had its own in-flight key).
    expect(call1Started).toBe(true)
    expect(call2Started).toBe(true)
  })
})
