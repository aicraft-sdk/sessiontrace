import { describe, it, expect, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import {
  McpServer, serveStdio, renderResult, validateArgs, ToolInputError, MAX_RESULT_CHARS,
  LEGACY_VERSIONS, MODERN_VERSIONS, type ToolDef,
} from './protocol.js'

const MODERN = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }

function echoTool(overrides: Partial<ToolDef> = {}): ToolDef {
  return {
    name: 'echo',
    title: 'Echo',
    description: 'returns its arguments',
    inputSchema: {
      type: 'object',
      properties: { n: { type: 'integer', minimum: 1, maximum: 5 }, mode: { type: 'string', enum: ['a', 'b'] }, tags: { type: 'array', items: { type: 'string' } }, flag: { type: 'boolean' } },
    },
    handler: async (args) => ({ got: args }),
    ...overrides,
  }
}

function server(tools: ToolDef[] = [echoTool()], log = vi.fn()) {
  return new McpServer({ name: 'sessiontrace', version: '9.9.9', instructions: 'use it', tools, log })
}

const req = (id: number, method: string, params?: Record<string, unknown>) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })

describe('legacy handshake (initialize)', () => {
  it('echoes a supported legacy version and declares tools only', async () => {
    const r = await server().handle(req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } }))
    expect(r).toEqual({
      jsonrpc: '2.0', id: 1,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'sessiontrace', version: '9.9.9' }, instructions: 'use it' },
    })
  })

  it('answers an unknown or modern version in initialize with the newest legacy version', async () => {
    for (const v of ['2099-01-01', '2026-07-28', undefined]) {
      const r = await server().handle(req(1, 'initialize', { protocolVersion: v }))
      expect((r!.result as { protocolVersion: string }).protocolVersion).toBe(LEGACY_VERSIONS[0])
    }
  })

  it('legacy results carry no modern fields', async () => {
    const r = await server().handle(req(2, 'tools/list'))
    expect(r!.result).not.toHaveProperty('resultType')
    expect(r!.result).not.toHaveProperty('ttlMs')
  })

  it('initialized and other notifications get no response; ping answers {}', async () => {
    const s = server()
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/whatever' })).toBeNull()
    expect(await s.handle(req(3, 'ping'))).toEqual({ jsonrpc: '2.0', id: 3, result: {} })
  })
})

describe('modern requests (per-request _meta)', () => {
  it('server/discover lists every supported version, tools capability, caching hints and serverInfo', async () => {
    const r = await server().handle(req(1, 'server/discover', { _meta: MODERN }))
    expect(r!.result).toEqual({
      resultType: 'complete',
      supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
      capabilities: { tools: {} },
      instructions: 'use it',
      ttlMs: 3_600_000,
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'sessiontrace', version: '9.9.9' } },
    })
  })

  it('tools/list and tools/call results carry resultType complete; list carries caching hints', async () => {
    const s = server()
    const list = (await s.handle(req(1, 'tools/list', { _meta: MODERN })))!.result as Record<string, unknown>
    expect(list['resultType']).toBe('complete')
    expect(list['ttlMs']).toBe(3_600_000)
    const call = (await s.handle(req(2, 'tools/call', { name: 'echo', arguments: {}, _meta: MODERN })))!.result as Record<string, unknown>
    expect(call['resultType']).toBe('complete')
    expect(call['isError']).toBe(false)
  })

  it('an unsupported version is UnsupportedProtocolVersionError (-32022) naming what is supported', async () => {
    for (const requested of ['1900-01-01', '2025-11-25', 42]) {
      const r = await server().handle(req(7, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': requested } }))
      expect(r!.error).toEqual({ code: -32022, message: 'Unsupported protocol version', data: { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested } })
    }
  })
})

describe('requests that are not valid', () => {
  it('rejects non-objects, a missing jsonrpc and batches with -32600', async () => {
    const s = server()
    expect((await s.handle('x'))!.error!.code).toBe(-32600)
    expect((await s.handle({ id: 1, method: 'ping' }))!.error!.code).toBe(-32600)
    const batch = await s.handle([req(1, 'ping')])
    expect(batch!.error).toEqual({ code: -32600, message: 'Batched requests are not supported' })
    expect((await s.handle({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }))!.error!.code).toBe(-32600)
  })

  it('an unknown method is -32601', async () => {
    expect((await server().handle(req(1, 'resources/list')))!.error).toEqual({ code: -32601, message: 'Method not found: resources/list' })
  })
})

describe('tools', () => {
  it('lists tools sorted by name, read-only annotations, no handler', async () => {
    const s = server([echoTool({ name: 'zeta' }), echoTool({ name: 'alpha' })])
    const { tools } = (await s.handle(req(1, 'tools/list')))!.result as { tools: Array<Record<string, unknown>> }
    expect(tools.map((t) => t['name'])).toEqual(['alpha', 'zeta'])
    expect(tools[0]).not.toHaveProperty('handler')
    expect(tools[0]!['annotations']).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false })
  })

  it('returns text and structuredContent for an object result', async () => {
    const r = (await server().handle(req(1, 'tools/call', { name: 'echo', arguments: { n: 2 } })))!.result as Record<string, unknown>
    expect(r['structuredContent']).toEqual({ got: { n: 2 } })
    expect(JSON.parse((r['content'] as Array<{ text: string }>)[0]!.text)).toEqual({ got: { n: 2 } })
  })

  it('reports bad arguments as a tool error the model can read, without calling the handler', async () => {
    const handler = vi.fn()
    const s = server([echoTool({ handler })])
    const bad = [{ n: 1.5 }, { n: 0 }, { n: 9 }, { mode: 'c' }, { tags: 'x' }, { tags: [1] }, { flag: 'yes' }]
    for (const args of bad) {
      const r = (await s.handle(req(1, 'tools/call', { name: 'echo', arguments: args })))!.result as Record<string, unknown>
      expect(r['isError']).toBe(true)
    }
    expect(handler).not.toHaveBeenCalled()
  })

  it('an unknown tool is a tool error listing the available names', async () => {
    const r = (await server().handle(req(1, 'tools/call', { name: 'nope' })))!.result as { isError: boolean; content: Array<{ text: string }> }
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toBe('Unknown tool: nope. Available: echo')
  })

  it('a ToolInputError is shown as is; any other failure is logged and reported with the tool name', async () => {
    const log = vi.fn()
    const s = server([
      echoTool({ name: 'input', handler: async () => { throw new ToolInputError('pass session_id') } }),
      echoTool({ name: 'boom', handler: async () => { throw new Error('disk on fire') } }),
    ], log)
    const a = (await s.handle(req(1, 'tools/call', { name: 'input' })))!.result as { isError: boolean; content: Array<{ text: string }> }
    expect(a).toMatchObject({ isError: true, content: [{ text: 'pass session_id' }] })
    const b = (await s.handle(req(2, 'tools/call', { name: 'boom' })))!.result as { isError: boolean; content: Array<{ text: string }> }
    expect(b).toMatchObject({ isError: true, content: [{ text: 'boom failed: disk on fire' }] })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]![0]).toContain('disk on fire')
  })

  it('notifications/cancelled aborts the call it names', async () => {
    let seen: AbortSignal | undefined
    const s = server([echoTool({ handler: (_a, ctx) => new Promise((resolve) => { seen = ctx.signal; ctx.signal.addEventListener('abort', () => resolve('stopped')) }) })])
    const pending = s.handle(req(5, 'tools/call', { name: 'echo' }))
    await new Promise((r) => setImmediate(r))
    expect(seen?.aborted).toBe(false)
    await s.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } })
    expect(seen?.aborted).toBe(true)
    expect(((await pending)!.result as { content: Array<{ text: string }> }).content[0]!.text).toBe('stopped')
  })
})

describe('validateArgs / renderResult', () => {
  it('requires required keys and ignores unknown ones', () => {
    expect(validateArgs({ required: ['a'] }, {})).toBe('a is required')
    expect(validateArgs({ properties: {} }, { extra: 1 })).toBeNull()
  })

  it('cuts a result past the cap and says how to narrow it', () => {
    const text = renderResult('x'.repeat(MAX_RESULT_CHARS + 10))
    expect(text.length).toBeLessThan(MAX_RESULT_CHARS + 200)
    expect(text).toContain('truncated')
    expect(renderResult({ a: 1 })).toBe('{\n  "a": 1\n}')
  })
})

describe('serveStdio', () => {
  it('answers line-delimited requests, a parse error, skips blank lines, and resolves after in-flight calls finish', async () => {
    let release!: () => void
    const slow = new Promise<void>((r) => { release = r })
    const s = server([
      echoTool({ name: 'slow', handler: async () => { await slow; return 'slow done' } }),
      echoTool({ name: 'fast', handler: async () => 'fast done' }),
    ])
    const input = new PassThrough()
    const out: string[] = []
    const done = serveStdio(s, input, { write: (c: string) => out.push(c) })
    input.write(`${JSON.stringify(req(1, 'tools/call', { name: 'slow' }))}\n\n`)
    input.write(`${JSON.stringify(req(2, 'tools/call', { name: 'fast' }))}\r\n{oops\n`)
    input.end()
    await new Promise((r) => setTimeout(r, 20))
    // The fast call answered while the slow one is still running.
    const early = out.map((l) => JSON.parse(l))
    expect(early.map((m) => m.id).sort()).toEqual([2, null].sort())
    expect(early.find((m) => m.id === null).error.code).toBe(-32700)
    let settled = false
    void done.then(() => { settled = true })
    await new Promise((r) => setTimeout(r, 10))
    expect(settled).toBe(false)
    release()
    await done
    expect(out.every((l) => l.endsWith('\n') && !l.slice(0, -1).includes('\n'))).toBe(true)
    expect(JSON.parse(out[2]!).id).toBe(1)
  })
})
