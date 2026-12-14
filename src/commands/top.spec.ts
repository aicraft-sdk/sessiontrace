import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Command } from 'commander'

// We test the registration function in isolation.
// Mock buildTopSnapshot to avoid filesystem reads during unit tests.
vi.mock('../live-sessions.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../live-sessions.js')>()
  return {
    ...original,
    buildTopSnapshot: vi.fn().mockResolvedValue([]),
  }
})

// Mock ink to avoid TTY rendering in tests.
vi.mock('ink', () => ({
  render: vi.fn(() => ({ waitUntilExit: () => Promise.resolve(), unmount: () => {} })),
  Box: 'Box',
  Text: 'Text',
  useApp: () => ({ exit: vi.fn() }),
  useInput: vi.fn(),
  useWindowSize: () => ({ columns: 80 }),
}))

async function loadRegister() {
  const { register } = await import('./top.js')
  return register
}

describe('top command registration', () => {
  it('registers --once flag', async () => {
    const register = await loadRegister()
    const program = new Command()
    register(program)
    const topCmd = program.commands.find(c => c.name() === 'top')
    expect(topCmd).toBeDefined()
    const help = topCmd!.helpInformation()
    expect(help).toContain('--once')
  })

  it('registers --json flag', async () => {
    const register = await loadRegister()
    const program = new Command()
    register(program)
    const topCmd = program.commands.find(c => c.name() === 'top')!
    const help = topCmd.helpInformation()
    expect(help).toContain('--json')
  })

  it('registers --provider flag', async () => {
    const register = await loadRegister()
    const program = new Command()
    register(program)
    const topCmd = program.commands.find(c => c.name() === 'top')!
    const help = topCmd.helpInformation()
    expect(help).toContain('--provider')
  })

  it('registers --refresh flag', async () => {
    const register = await loadRegister()
    const program = new Command()
    register(program)
    const topCmd = program.commands.find(c => c.name() === 'top')!
    const help = topCmd.helpInformation()
    expect(help).toContain('--refresh')
  })

  it('registers --ports flag', async () => {
    const register = await loadRegister()
    const program = new Command()
    register(program)
    const topCmd = program.commands.find(c => c.name() === 'top')!
    const help = topCmd.helpInformation()
    expect(help).toContain('--ports')
  })
})

describe('top --json snapshot', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(process, 'exit').mockImplementation((() => {}) as typeof process.exit)
  })

  afterEach(() => {
    consoleSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('outputs valid JSON with sessions array when --json is passed', async () => {
    const { buildTopSnapshot } = await import('../live-sessions.js')
    vi.mocked(buildTopSnapshot).mockResolvedValueOnce([
      {
        sessionId: 'abc123',
        cwd: '/home/user/project',
        modelName: 'Sonnet 4.6',
        inputTokens: 1000,
        outputTokens: 500,
        totalCostUsd: 0.05,
        burnRateUsdPerHour: 0.1,
        contextPct: 25,
        status: 'live',
        lastTs: '2026-06-23T12:00:00Z',
      },
    ])

    const register = await loadRegister()
    const program = new Command()
    program.exitOverride()
    register(program)

    // Simulate parse of `top --json`
    await program.parseAsync(['node', 'tokentracker', 'top', '--json'])

    const calls = consoleSpy.mock.calls
    expect(calls.length).toBeGreaterThan(0)
    const jsonOutput = calls.find(c => {
      try { JSON.parse(c[0] as string); return true } catch { return false }
    })
    expect(jsonOutput).toBeDefined()
    const parsed = JSON.parse(jsonOutput![0] as string) as { sessions: unknown[] }
    expect(parsed).toHaveProperty('sessions')
    expect(Array.isArray(parsed.sessions)).toBe(true)
  })

  it('adds livenessPartial only when the snapshot reports unreadable live files', async () => {
    const { buildTopSnapshot } = await import('../live-sessions.js')
    const run = async (): Promise<Record<string, unknown>> => {
      consoleSpy.mockClear()
      const register = await loadRegister()
      const program = new Command()
      program.exitOverride()
      register(program)
      await program.parseAsync(['node', 'tokentracker', 'top', '--json'])
      return JSON.parse(consoleSpy.mock.calls[0]![0] as string) as Record<string, unknown>
    }
    vi.mocked(buildTopSnapshot).mockImplementationOnce(async (_p, deps) => { deps?.onPartial?.({ unreadable: 2, oversize: 1 }); return [] })
    expect((await run())['livenessPartial']).toEqual({ unreadable: 2, oversize: 1 })
    vi.mocked(buildTopSnapshot).mockResolvedValueOnce([])
    expect(await run()).not.toHaveProperty('livenessPartial')
  })
})
