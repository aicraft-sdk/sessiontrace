import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'
import type { WorklogService } from '../worklog/service.js'

// serve.ts loads timeline/server.js and with it the provider modules, which capture homedir()
// at import time: isolate every data-path env var BEFORE the dynamic imports.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let serve: typeof import('./serve.js')
let serverMod: typeof import('../timeline/server.js')
let workMod: typeof import('../timeline/server-worklog.js')

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-serve-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-serve-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-serve-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-serve-claude-')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-serve-log-'), 'events.jsonl')
  isolateDataPathEnv(mkTmp)
  serve = await import('./serve.js')
  serverMod = await import('../timeline/server.js')
  workMod = await import('../timeline/server-worklog.js')
})

afterAll(() => {
  workMod.setWorklogServiceForTest(null)
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function stubService(onClose: () => void): WorklogService {
  return {
    today: () => '2026-10-01', day: () => Promise.reject(new Error('unused')), status: () => Promise.reject(new Error('unused')),
    week: () => Promise.reject(new Error('unused')), insights: () => Promise.reject(new Error('unused')), projectKeys: () => Promise.reject(new Error('unused')),
    settled: () => Promise.resolve(), flush: () => undefined, close: onClose,
  }
}

async function started() {
  const closed = vi.fn()
  workMod.setWorklogServiceForTest(stubService(closed))
  const { server, port } = await serverMod.listen(0)
  const proc = new EventEmitter()
  const exit = vi.fn<(code: number) => void>()
  return { server, port, proc, exit, closed }
}

describe('installShutdownHandlers', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)('%s closes the server and the work log service (final index save), and only then exits 0', async (signal) => {
    const { server, proc, exit, closed } = await started()
    serve.installShutdownHandlers(server, { proc, exit })
    proc.emit(signal)
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1))
    expect(exit).toHaveBeenCalledWith(0)
    expect(server.listening).toBe(false)
    expect(closed).toHaveBeenCalledTimes(1) // closed before exit was called, so the save ran
  })

  it('an open keep-alive connection does not hold shutdown up', async () => {
    const { server, port, proc, exit, closed } = await started()
    serve.installShutdownHandlers(server, { proc, exit, graceMs: 5000 })
    const sock = connect(port, '127.0.0.1')
    await new Promise<void>((r) => sock.once('connect', () => r()))
    sock.on('error', () => undefined)
    proc.emit('SIGTERM')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
    expect(closed).toHaveBeenCalledTimes(1)
    sock.destroy()
  })

  it('a server that never closes is abandoned after the grace period with exit 1', async () => {
    const proc = new EventEmitter()
    const exit = vi.fn<(code: number) => void>()
    const stuck = { close: () => stuck, closeAllConnections: () => undefined, once: () => stuck } as unknown as import('node:http').Server
    serve.installShutdownHandlers(stuck, { proc, exit, graceMs: 20 })
    proc.emit('SIGINT')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
  })

  it('abandoning a server that will not close prints one stderr line before exit 1', async () => {
    const proc = new EventEmitter()
    const exit = vi.fn<(code: number) => void>()
    const log = vi.fn<(message: string) => void>()
    const stuck = { close: () => stuck, closeAllConnections: () => undefined, once: () => stuck } as unknown as import('node:http').Server
    serve.installShutdownHandlers(stuck, { proc, exit, graceMs: 20, log })
    proc.emit('SIGINT')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    expect(log.mock.calls).toEqual([['serve: the server did not close within 20 ms; exiting without waiting for it']])
  })

  it('SIGINT then SIGTERM shuts down once: one server close, one service close, one exit(0)', async () => {
    const { server, proc, exit, closed } = await started()
    const closeSpy = vi.spyOn(server, 'close')
    serve.installShutdownHandlers(server, { proc, exit })
    proc.emit('SIGINT')
    proc.emit('SIGTERM')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(exit.mock.calls).toEqual([[0]])
  })

  it('a close error exits 1 and says why instead of reporting a clean exit', async () => {
    const proc = new EventEmitter()
    const exit = vi.fn<(code: number) => void>()
    const messages: string[] = []
    const failing = { close: (cb: (err?: Error) => void) => { cb(Object.assign(new Error('boom'), { code: 'EBUSY' })); return failing }, closeAllConnections: () => undefined } as unknown as import('node:http').Server
    serve.installShutdownHandlers(failing, { proc, exit, log: (m) => messages.push(m) })
    proc.emit('SIGTERM')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1))
    expect(exit).toHaveBeenCalledWith(1)
    expect(messages.join('\n')).toMatch(/serve: could not close the server cleanly.*boom/)
  })

  it('a server that is already closed (ERR_SERVER_NOT_RUNNING) is a clean exit 0', async () => {
    const proc = new EventEmitter()
    const exit = vi.fn<(code: number) => void>()
    const closedAlready = { close: (cb: (err?: Error) => void) => { cb(Object.assign(new Error('not running'), { code: 'ERR_SERVER_NOT_RUNNING' })); return closedAlready }, closeAllConnections: () => undefined } as unknown as import('node:http').Server
    serve.installShutdownHandlers(closedAlready, { proc, exit })
    proc.emit('SIGINT')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
  })

  it('the grace timer gives up only once the full grace has elapsed, and only once, even after two signals', async () => {
    vi.useFakeTimers()
    try {
      const proc = new EventEmitter()
      const exit = vi.fn<(code: number) => void>()
      const stuck = { close: () => stuck, closeAllConnections: () => undefined } as unknown as import('node:http').Server
      serve.installShutdownHandlers(stuck, { proc, exit, graceMs: 1000 })
      proc.emit('SIGINT')
      await vi.advanceTimersByTimeAsync(900)
      proc.emit('SIGTERM') // must not restart or double the timer
      await vi.advanceTimersByTimeAsync(99)
      expect(exit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2)
      expect(exit.mock.calls).toEqual([[1]])
      await vi.advanceTimersByTimeAsync(5000)
      expect(exit).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a close that completes at the last moment is not overtaken by the grace timer', async () => {
    vi.useFakeTimers()
    try {
      const proc = new EventEmitter()
      const exit = vi.fn<(code: number) => void>()
      let finish: (err?: Error) => void = () => undefined
      const slow = { close: (cb: (err?: Error) => void) => { finish = cb; return slow }, closeAllConnections: () => undefined } as unknown as import('node:http').Server
      serve.installShutdownHandlers(slow, { proc, exit, graceMs: 1000 })
      proc.emit('SIGINT')
      await vi.advanceTimersByTimeAsync(999)
      finish()
      await vi.advanceTimersByTimeAsync(10)
      expect(exit.mock.calls).toEqual([[0]])
    } finally {
      vi.useRealTimers()
    }
  })

  it('handles each signal once and the disposer removes the listeners', async () => {
    const { server, proc, exit } = await started()
    const dispose = serve.installShutdownHandlers(server, { proc, exit })
    expect(proc.listenerCount('SIGINT')).toBe(1)
    expect(proc.listenerCount('SIGTERM')).toBe(1)
    dispose()
    expect(proc.listenerCount('SIGINT')).toBe(0)
    expect(proc.listenerCount('SIGTERM')).toBe(0)
    await new Promise<void>((r) => server.close(() => r()))
  })
})

describe('installShutdownHandlers repeated signals', () => {
  it('a second SIGINT while the server is closing is swallowed (a once handler would let the default kill the process before the final save)', async () => {
    const { server, proc, exit, closed } = await started()
    serve.installShutdownHandlers(server, { proc, exit })
    expect(proc.emit('SIGINT')).toBe(true)
    // The real process dies on a signal nobody listens for: the listener must still be there for the second one.
    expect(proc.listenerCount('SIGINT')).toBe(1)
    expect(proc.emit('SIGINT')).toBe(true)
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1))
    expect(exit.mock.calls).toEqual([[0]])
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('the grace timer still gives up with exit 1 after repeated signals', async () => {
    vi.useFakeTimers()
    try {
      const proc = new EventEmitter()
      const exit = vi.fn<(code: number) => void>()
      const stuck = { close: () => stuck, closeAllConnections: () => undefined } as unknown as import('node:http').Server
      serve.installShutdownHandlers(stuck, { proc, exit, graceMs: 1000, log: () => undefined })
      proc.emit('SIGINT')
      proc.emit('SIGINT')
      proc.emit('SIGTERM')
      await vi.advanceTimersByTimeAsync(1001)
      expect(exit.mock.calls).toEqual([[1]])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('shutdownWhenStdinCloses (serve --exit-with-stdin)', () => {
  it.each(['end', 'close'] as const)('stdin %s triggers shutdown once', async (event) => {
    const { PassThrough } = await import('node:stream')
    const stdin = new PassThrough()
    const trigger = vi.fn()
    serve.shutdownWhenStdinCloses(stdin as unknown as NodeJS.ReadStream, trigger)
    stdin.emit(event)
    stdin.emit('close')
    expect(trigger).toHaveBeenCalledTimes(1)
  })

  it('a real pipe that the parent closes shuts the server down through the signal path', async () => {
    const { PassThrough } = await import('node:stream')
    const { server, proc, exit, closed } = await started()
    serve.installShutdownHandlers(server, { proc, exit })
    const stdin = new PassThrough()
    serve.shutdownWhenStdinCloses(stdin as unknown as NodeJS.ReadStream, () => { proc.emit('SIGTERM') })
    stdin.write('ignored')
    stdin.end()
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('stops watching once disposed', async () => {
    const { PassThrough } = await import('node:stream')
    const stdin = new PassThrough()
    const trigger = vi.fn()
    const dispose = serve.shutdownWhenStdinCloses(stdin as unknown as NodeJS.ReadStream, trigger)
    dispose()
    stdin.emit('end')
    expect(trigger).not.toHaveBeenCalled()
  })
})

describe('serve --strict-host (listen with strictHost)', () => {
  async function get(port: number, path: string, host: string): Promise<number> {
    const { request } = await import('node:http')
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      req.on('error', reject)
      req.end()
    })
  }

  it('refuses a rebinding Host with 421 and answers loopback names', async () => {
    workMod.setWorklogServiceForTest(stubService(() => undefined))
    const { server, port } = await serverMod.listen(0, '127.0.0.1', { strictHost: true })
    try {
      expect(await get(port, '/api/hooks/status', `evil.example:${port}`)).toBe(421)
      expect(await get(port, '/api/hooks/status', `127.0.0.1:${port}`)).toBe(200)
      expect(await get(port, '/api/hooks/status', `localhost:${port}`)).toBe(200)
    } finally {
      server.close()
    }
  })

  it('stays off by default, so port forwards keep working', async () => {
    workMod.setWorklogServiceForTest(stubService(() => undefined))
    const { server, port } = await serverMod.listen(0)
    try {
      expect(await get(port, '/api/hooks/status', `forwarded.example:${port}`)).toBe(200)
    } finally {
      server.close()
    }
  })
})

describe('serve --app (listen with app)', () => {
  async function page(port: number): Promise<string> {
    const { request } = await import('node:http')
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/' }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => { body += c })
        res.on('end', () => resolve(body))
      })
      req.on('error', reject)
      req.end()
    })
  }

  it('marks the page for the desktop app, so setup hints point to its Settings', async () => {
    workMod.setWorklogServiceForTest(stubService(() => undefined))
    const { server, port } = await serverMod.listen(0, '127.0.0.1', { app: true })
    try {
      const html = await page(port)
      expect(html).toContain('<html lang="en" data-app="1">')
      expect(html).toContain('class="cli-only"') // the CLI setup hint, hidden in the app (its Settings is in the sidebar)
    } finally {
      server.close()
    }
  })

  it('keeps the CLI page unchanged by default', async () => {
    workMod.setWorklogServiceForTest(stubService(() => undefined))
    const { server, port } = await serverMod.listen(0)
    try {
      const html = await page(port)
      expect(html).toContain('<html lang="en">')
      expect(html).not.toContain('data-app="1"')
    } finally {
      server.close()
    }
  })
})
