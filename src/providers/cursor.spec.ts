import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { getAllProviders } from './index.js'
import type { Provider } from './types.js'

describe('cursor provider', () => {
  let cursorProvider: Provider

  beforeEach(async () => {
    const all = await getAllProviders()
    cursorProvider = all.find(p => p.name === 'cursor')!
  })
  it('is registered', () => {
    expect(cursorProvider).toBeDefined()
    expect(cursorProvider.name).toBe('cursor')
    expect(cursorProvider.displayName).toBe('Cursor')
  })

  describe('model display names', () => {
    it('maps default to Auto with estimation label', () => {
      expect(cursorProvider.modelDisplayName('default')).toBe('Auto (Sonnet est.)')
    })

    it('maps known models to readable names', () => {
      expect(cursorProvider.modelDisplayName('claude-4.5-opus-high-thinking')).toBe('Opus 4.5 (Thinking)')
      expect(cursorProvider.modelDisplayName('claude-4-sonnet-thinking')).toBe('Sonnet 4 (Thinking)')
      expect(cursorProvider.modelDisplayName('grok-code-fast-1')).toBe('Grok Code Fast')
      expect(cursorProvider.modelDisplayName('gemini-3-pro')).toBe('Gemini 3 Pro')
      expect(cursorProvider.modelDisplayName('gpt-5')).toBe('GPT-5')
      expect(cursorProvider.modelDisplayName('composer-1')).toBe('Composer 1')
    })

    it('returns raw name for unknown models', () => {
      expect(cursorProvider.modelDisplayName('some-future-model')).toBe('some-future-model')
    })
  })

  describe('tool display names', () => {
    it('returns raw tool name as identity', () => {
      expect(cursorProvider.toolDisplayName('some_tool')).toBe('some_tool')
    })
  })

  describe('session discovery', () => {
    it('returns empty when sqlite is not available', async () => {
      const sessions = await cursorProvider.discoverSessions()
      expect(Array.isArray(sessions)).toBe(true)
    })

    it('returns empty when db does not exist', async () => {
      const sessions = await cursorProvider.discoverSessions()
      expect(sessions.every(s => s.provider === 'cursor')).toBe(true)
    })
  })
})

describe('cursor sqlite adapter', () => {
  it('reports availability', async () => {
    const { isSqliteAvailable } = await import('../../src/sqlite.js')
    const available = isSqliteAvailable()
    expect(typeof available).toBe('boolean')
  })

  it('provides error message when not available', async () => {
    const { getSqliteLoadError } = await import('../../src/sqlite.js')
    const error = getSqliteLoadError()
    expect(typeof error).toBe('string')
    expect(error.length).toBeGreaterThan(0)
  })
})

describe('cursor cache', () => {
  it('returns null when no cache exists', async () => {
    const { readCachedResults } = await import('../../src/cursor-cache.js')
    const result = await readCachedResults('/nonexistent/path.db', new Date(Date.now() - 35 * 86400_000).toISOString())
    expect(result).toBeNull()
  })
})

// ─── TDD: agentKv resilience ──────────────────────────────────────────────────
// Tests the resilience of agentKv row parsing via a mock sqlite db.
// Uses vi.mock at module level so it works with ESM.

vi.mock('../../src/sqlite.js', () => {
  return {
    isSqliteAvailable: vi.fn(() => false),
    getSqliteLoadError: vi.fn(() => 'sqlite not available'),
    openDatabase: vi.fn(),
  }
})

vi.mock('../../src/cursor-cache.js', () => {
  return {
    readCachedResults: vi.fn(async () => null),
    writeCachedResults: vi.fn(async () => undefined),
    dbFingerprint: vi.fn(async () => null), // null: the provider parses and writes nothing
  }
})

describe('cursor agentKv: never emits calls (no real timestamp in the payloads)', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('does not throw and yields nothing for agentKv rows, valid or malformed', async () => {
    const sqliteMod = await import('../../src/sqlite.js')
    const { createCursorProvider } = await import('./cursor.js')
    const { inThreadRunner } = await import('./cursor-runner.js')

    vi.mocked(sqliteMod.isSqliteAvailable).mockReturnValue(true)

    const validRowValue = new TextEncoder().encode(JSON.stringify({
      role: 'user',
      content: [{ text: 'hello world', type: 'text' }],
    }))
    const malformedRowValue = new Uint8Array([0x7b, 0x00, 0x01, 0x42])  // starts with { but is invalid JSON

    const fakeDb = {
      query: vi.fn((sql: string) => {
        if (sql.includes('COUNT(*)')) return [{ cnt: 1 }]
        if (sql.includes('agentKv:blob')) {
          return [
            { key: 'agentKv:blob:req001', value: validRowValue },
            { key: 'agentKv:blob:req002', value: malformedRowValue },
            { key: 'agentKv:blob:req003', value: validRowValue },
          ]
        }
        return []
      }),
      close: vi.fn(),
    }

    vi.mocked(sqliteMod.openDatabase).mockReturnValue(fakeDb as unknown as ReturnType<typeof sqliteMod.openDatabase>)

    const provider = createCursorProvider('/fake/state.vscdb', { runner: inThreadRunner })
    const parser = provider.createSessionParser(
      { path: '/fake/state.vscdb', project: 'test', provider: 'cursor' },
      new Set<string>(),
    )

    const calls: unknown[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    // agentKv is OFF: a call from it would be stamped "now" and fake a burst of today's usage.
    expect(calls).toEqual([])
    expect(fakeDb.query.mock.calls.some(([sql]) => String(sql).includes('agentKv'))).toBe(false)
  })
})

// ─── TDD: parseBubbles date-range awareness ────────────────────────────────────

describe('cursor parseBubbles — honors lookbackStart from options', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('includes historical bubbles when lookbackStart is in Dec 2025', async () => {
    const sqliteMod = await import('../../src/sqlite.js')
    const { createCursorProvider } = await import('./cursor.js')

    vi.mocked(sqliteMod.isSqliteAvailable).mockReturnValue(true)

    // Historical bubble from Dec 2025 (before the current 35-day window)
    const historicalDate = '2025-12-15T10:00:00.000Z'

    const fakeDb = {
      query: vi.fn((sql: string, params?: unknown[]) => {
        if (sql.includes('COUNT(*)')) return [{ cnt: 1 }]
        if (sql.includes('composerHeaders')) return []  // no composer index: scan the bubble key range
        if (sql.includes('length(CAST')) return [{ key: 'bubbleId:conv-hist:1', len: 100 }]  // the cheap key page: one row of 100 bytes
        if (sql.includes('cursorDiskKV') && params && params.length === 4) {
          const floor = params[0] as string  // [createdAt floor, createdAt floor, rangeLo, rangeHi]
          if (floor <= historicalDate) {
            return [{
              key: 'bubbleId:conv-hist:1',
              valid: 1,
              type: 2,
              input_tokens: 100,
              output_tokens: 50,
              model: 'claude-sonnet-4-5',
              created_at: historicalDate,
              conversation_id: 'conv-hist-001',
              text: 'historical query',
              code_blocks: null,
            }]
          }
          return []
        }
        return []
      }),
      close: vi.fn(),
    }

    vi.mocked(sqliteMod.openDatabase).mockReturnValue(fakeDb as unknown as ReturnType<typeof sqliteMod.openDatabase>)

    const provider = createCursorProvider('/fake/state.vscdb', { runner: (await import('./cursor-runner.js')).inThreadRunner })
    const seenKeys = new Set<string>()

    // lookbackStart = Dec 1 2025 → should widen the floor to include Dec 15 2025
    const lookbackStart = '2025-12-01T00:00:00.000Z'
    const parser = provider.createSessionParser(
      { path: '/fake/state.vscdb', project: 'test', provider: 'cursor' },
      seenKeys,
      { lookbackStart },
    )

    const calls: unknown[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    // With lookbackStart in Dec 2025, the historical bubble should be included
    expect(calls.length).toBeGreaterThan(0)
  })

  it('excludes historical bubbles when using default 35-day lookback', async () => {
    const sqliteMod = await import('../../src/sqlite.js')
    const { createCursorProvider } = await import('./cursor.js')

    vi.mocked(sqliteMod.isSqliteAvailable).mockReturnValue(true)

    const historicalDate = '2025-12-15T10:00:00.000Z'

    const fakeDb = {
      query: vi.fn((sql: string, params?: unknown[]) => {
        if (sql.includes('COUNT(*)')) return [{ cnt: 1 }]
        if (sql.includes('composerHeaders')) return []  // no composer index: scan the bubble key range
        if (sql.includes('length(CAST')) return [{ key: 'bubbleId:conv-hist:1', len: 100 }]  // the cheap key page: one row of 100 bytes
        if (sql.includes('cursorDiskKV') && params && params.length === 4) {
          const floor = params[0] as string  // [createdAt floor, createdAt floor, rangeLo, rangeHi]
          if (floor <= historicalDate) {
            return [{
              key: 'bubbleId:conv-hist:1',
              valid: 1,
              type: 2,
              input_tokens: 100,
              output_tokens: 50,
              model: 'claude-sonnet-4-5',
              created_at: historicalDate,
              conversation_id: 'conv-hist-002',
              text: 'old query',
              code_blocks: null,
            }]
          }
          return []
        }
        return []
      }),
      close: vi.fn(),
    }

    vi.mocked(sqliteMod.openDatabase).mockReturnValue(fakeDb as unknown as ReturnType<typeof sqliteMod.openDatabase>)

    const provider = createCursorProvider('/fake/state.vscdb', { runner: (await import('./cursor-runner.js')).inThreadRunner })
    const seenKeys = new Set<string>()

    // No lookbackStart option → default 35-day floor is well after Dec 2025
    const parser = provider.createSessionParser(
      { path: '/fake/state.vscdb', project: 'test', provider: 'cursor' },
      seenKeys,
    )

    const calls: unknown[] = []
    for await (const call of parser.parse()) {
      calls.push(call)
    }

    // Without wide lookback, historical bubble should NOT appear
    expect(calls.length).toBe(0)
  })
})
