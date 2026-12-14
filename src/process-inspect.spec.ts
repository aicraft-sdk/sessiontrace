import { describe, it, expect, vi, beforeEach } from 'vitest'

// ESM gotcha: vi.spyOn('node:child_process') fails because native ESM module
// namespaces are not configurable. Use vi.mock() with a factory instead.
// cf: tokentracker patterns.md — same pattern as fs mocking in other spec files.
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}))

const LSOF_FIXTURE = `COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
node      12345   user   22u  IPv4 0x00000001      0t0  TCP *:3000 (LISTEN)
node      12346   user   22u  IPv6 0x00000002      0t0  TCP *:8080 (LISTEN)
sshd        500   root   22u  IPv4 0x00000003      0t0  TCP *:22 (LISTEN)
`

// Low-port-only fixture (all ports <= 1024).
const LSOF_LOW_PORTS_FIXTURE = `COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
sshd        500   root   22u  IPv4 0x00000003      0t0  TCP *:22 (LISTEN)
nginx       501   root   80u  IPv4 0x00000004      0t0  TCP *:80 (LISTEN)
`

// Edge case: alternate lsof format with explicit host IP
const LSOF_HOST_IP_FIXTURE = `COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
node      99999   user   10u  IPv4 0x00000005      0t0  TCP 127.0.0.1:4200 (LISTEN)
`

type ExecFileCallback = (err: Error | null, stdout: string, stderr: string) => void
type MockExecFile = (cmd: string, args: string[], options: unknown, callback: ExecFileCallback) => void

describe('inspectPorts', () => {
  beforeEach(async () => {
    vi.resetModules()
    vi.resetAllMocks()
  })

  async function getExecFileMock(): Promise<ReturnType<typeof vi.fn>> {
    const mod = await import('node:child_process')
    return mod.execFile as unknown as ReturnType<typeof vi.fn>
  }

  it('returns empty array and unsupported-platform error on Windows', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

    try {
      const { inspectPorts } = await import('./process-inspect.js')
      const result = await inspectPorts()
      expect(result.listeningPorts).toEqual([])
      expect(result.error).toBe('unsupported platform')
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('returns empty array and lsof-unavailable error when execFile rejects with ENOENT', async () => {
    const execFileMock = await getExecFileMock()
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      const err = Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' })
      callback(err, '', '')
    })

    const { inspectPorts } = await import('./process-inspect.js')
    const result = await inspectPorts()
    expect(result.listeningPorts).toEqual([])
    expect(result.error).toBe('lsof unavailable')
  })

  it('returns empty array and error message when execFile rejects with any error', async () => {
    const execFileMock = await getExecFileMock()
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      callback(new Error('permission denied'), '', '')
    })

    const { inspectPorts } = await import('./process-inspect.js')
    const result = await inspectPorts()
    expect(result.listeningPorts).toEqual([])
    expect(typeof result.error).toBe('string')
    expect(result.error!.length).toBeGreaterThan(0)
  })

  it('parses lsof output correctly — extracts port, pid, and command', async () => {
    const execFileMock = await getExecFileMock()
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      callback(null, LSOF_FIXTURE, '')
    })

    const { inspectPorts } = await import('./process-inspect.js')
    const result = await inspectPorts()

    expect(result.error).toBeUndefined()
    const port3000 = result.listeningPorts.find(p => p.port === 3000)
    expect(port3000).toBeDefined()
    expect(port3000!.pid).toBe(12345)
    expect(port3000!.command).toBe('node')

    const port8080 = result.listeningPorts.find(p => p.port === 8080)
    expect(port8080).toBeDefined()
    expect(port8080!.pid).toBe(12346)
    expect(port8080!.command).toBe('node')
  })

  it('filters out ports <= 1024 (system ports)', async () => {
    const execFileMock = await getExecFileMock()
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      callback(null, LSOF_FIXTURE, '')
    })

    const { inspectPorts } = await import('./process-inspect.js')
    const result = await inspectPorts()

    // Port 22 from fixture must be filtered out.
    const port22 = result.listeningPorts.find(p => p.port === 22)
    expect(port22).toBeUndefined()

    // Only dev ports should remain.
    expect(result.listeningPorts.every(p => p.port > 1024)).toBe(true)
  })

  it('returns empty listening ports when all ports are <= 1024', async () => {
    const execFileMock = await getExecFileMock()
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      callback(null, LSOF_LOW_PORTS_FIXTURE, '')
    })

    const { inspectPorts } = await import('./process-inspect.js')
    const result = await inspectPorts()

    expect(result.listeningPorts).toEqual([])
    expect(result.error).toBeUndefined()
  })

  it('parses lsof output with explicit host IP (127.0.0.1:4200)', async () => {
    const execFileMock = await getExecFileMock()
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      callback(null, LSOF_HOST_IP_FIXTURE, '')
    })

    const { inspectPorts } = await import('./process-inspect.js')
    const result = await inspectPorts()

    const port4200 = result.listeningPorts.find(p => p.port === 4200)
    expect(port4200).toBeDefined()
    expect(port4200!.pid).toBe(99999)
    expect(port4200!.command).toBe('node')
  })

  it('never throws — returns error shape on failure', async () => {
    const execFileMock = await getExecFileMock()
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, callback: ExecFileCallback) => {
      callback(new Error('unexpected failure'), '', '')
    })

    const { inspectPorts } = await import('./process-inspect.js')
    await expect(inspectPorts()).resolves.not.toThrow()
    const result = await inspectPorts()
    expect(result).toHaveProperty('listeningPorts')
    expect(result).toHaveProperty('error')
  })
})
