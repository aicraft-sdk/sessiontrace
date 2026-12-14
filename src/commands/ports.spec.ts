import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Command } from 'commander'

// Mock process-inspect to avoid real system calls.
vi.mock('../process-inspect.js', () => ({
  inspectPorts: vi.fn().mockResolvedValue({ listeningPorts: [], error: undefined }),
}))

async function loadRegister() {
  const { register } = await import('./ports.js')
  return register
}

describe('ports command registration', () => {
  it('registers the ports command', async () => {
    const register = await loadRegister()
    const program = new Command()
    register(program)
    const cmd = program.commands.find(c => c.name() === 'ports')
    expect(cmd).toBeDefined()
  })

  it('registers --json flag', async () => {
    const register = await loadRegister()
    const program = new Command()
    register(program)
    const cmd = program.commands.find(c => c.name() === 'ports')!
    expect(cmd.helpInformation()).toContain('--json')
  })
})

describe('ports --json output', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>
  let stderrSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true) as unknown as ReturnType<typeof vi.spyOn>
  })

  afterEach(() => {
    consoleSpy.mockRestore()
    stderrSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('outputs JSON with listeningPorts array when --json is passed', async () => {
    const { inspectPorts } = await import('../process-inspect.js')
    vi.mocked(inspectPorts).mockResolvedValueOnce({
      listeningPorts: [
        { port: 3000, pid: 12345, command: 'node' },
      ],
    })

    const register = await loadRegister()
    const program = new Command()
    program.exitOverride()
    register(program)

    await program.parseAsync(['node', 'tt', 'ports', '--json'])

    const calls = consoleSpy.mock.calls
    const jsonCall = calls.find(c => {
      try { JSON.parse(c[0] as string); return true } catch { return false }
    })
    expect(jsonCall).toBeDefined()
    const parsed = JSON.parse(jsonCall![0] as string) as { listeningPorts: unknown[] }
    expect(parsed).toHaveProperty('listeningPorts')
    expect(Array.isArray(parsed.listeningPorts)).toBe(true)
    expect(parsed.listeningPorts).toHaveLength(1)
  })

  it('prints warning to stderr and exits 0 when error is returned', async () => {
    const { inspectPorts } = await import('../process-inspect.js')
    vi.mocked(inspectPorts).mockResolvedValueOnce({
      listeningPorts: [],
      error: 'lsof unavailable',
    })

    const register = await loadRegister()
    const program = new Command()
    program.exitOverride()
    register(program)

    // Should NOT throw (not a hard failure).
    await expect(
      program.parseAsync(['node', 'tt', 'ports'])
    ).resolves.not.toThrow()

    // stderr should contain the warning.
    const stderrOutput = stderrSpy.mock.calls.map(c => String(c[0])).join('')
    expect(stderrOutput).toContain('lsof unavailable')
  })
})
