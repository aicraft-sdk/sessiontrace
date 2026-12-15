// A small Model Context Protocol server: JSON-RPC 2.0 over stdio (one JSON message per line), tools only.
//
// Dual-era, so it works with the clients people run today and the ones that follow:
// - legacy clients (protocol 2025-11-25 and earlier) open with `initialize`; the version is negotiated there.
// - modern clients (2026-07-28) send no handshake: every request carries its version in
//   `params._meta['io.modelcontextprotocol/protocolVersion']`, and `server/discover` lists what we support.
// No resources, prompts, sampling, roots or logging: the server answers questions about local session data and
// never sends a request of its own. Nothing here touches the network.

import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'

/** Where responses go: process.stdout in the CLI (only the protocol may write there). */
export type Sink = { write(chunk: string): unknown }

export const MODERN_VERSIONS = ['2026-07-28'] as const
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
const SUPPORTED: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS]

const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo'

export const PARSE_ERROR = -32700
export const INVALID_REQUEST = -32600
export const METHOD_NOT_FOUND = -32601
export const INVALID_PARAMS = -32602
export const INTERNAL_ERROR = -32603
export const UNSUPPORTED_PROTOCOL_VERSION = -32022

/** Tool results are text for the model; this caps one result so a huge answer cannot flood the agent's context. */
export const MAX_RESULT_CHARS = 60_000

export type JsonSchema = Record<string, unknown>

export type ToolContext = { signal: AbortSignal }

export type ToolDef = {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>
}

/** Thrown by a handler for a bad argument: reported to the model as a tool error it can correct. */
export class ToolInputError extends Error {}

export type ServerOptions = {
  name: string
  version: string
  title?: string
  instructions?: string
  tools: ToolDef[]
  /** Where unexpected handler failures are reported (stderr in the CLI; stdout is the protocol channel). */
  log?: (message: string) => void
}

type Id = string | number
type Response = { jsonrpc: '2.0'; id: Id | null; result?: unknown; error?: { code: number; message: string; data?: unknown } }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isId = (v: unknown): v is Id => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))

function errorResponse(id: Id | null, code: number, message: string, data?: unknown): Response {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } }
}

/** Checks the argument types the tools declare (type, enum, integer bounds); unknown keys are ignored. */
export function validateArgs(schema: JsonSchema, args: Record<string, unknown>): string | null {
  const props = (schema['properties'] ?? {}) as Record<string, JsonSchema>
  for (const key of (schema['required'] ?? []) as string[]) {
    if (args[key] === undefined) return `${key} is required`
  }
  for (const [key, value] of Object.entries(args)) {
    const p = props[key]
    if (!p || value === undefined || value === null) continue
    const type = p['type']
    if (type === 'string' && typeof value !== 'string') return `${key} must be a string`
    if (type === 'boolean' && typeof value !== 'boolean') return `${key} must be a boolean`
    if (type === 'integer' && !(typeof value === 'number' && Number.isInteger(value))) return `${key} must be an integer`
    if (type === 'array') {
      if (!Array.isArray(value)) return `${key} must be an array`
      const itemType = (p['items'] as JsonSchema | undefined)?.['type']
      if (itemType === 'string' && value.some((x) => typeof x !== 'string')) return `${key} must be an array of strings`
    }
    const allowed = p['enum'] as unknown[] | undefined
    if (allowed && !allowed.includes(value)) return `${key} must be one of ${allowed.join(', ')}`
    if (typeof value === 'number') {
      const min = p['minimum'] as number | undefined
      const max = p['maximum'] as number | undefined
      if (min !== undefined && value < min) return `${key} must be at least ${min}`
      if (max !== undefined && value > max) return `${key} must be at most ${max}`
    }
  }
  return null
}

/** The text a tool result carries: pretty JSON, cut at MAX_RESULT_CHARS with a note the model can act on. */
export function renderResult(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  if (text.length <= MAX_RESULT_CHARS) return text
  return `${text.slice(0, MAX_RESULT_CHARS)}\n… [truncated at ${MAX_RESULT_CHARS} characters: narrow the request with limit, since or session_id]`
}

export class McpServer {
  private readonly tools: Map<string, ToolDef>
  private readonly inflight = new Map<Id, AbortController>()
  private readonly log: (message: string) => void

  constructor(private readonly opts: ServerOptions) {
    this.tools = new Map(opts.tools.map((t) => [t.name, t]))
    this.log = opts.log ?? (() => {})
  }

  private serverInfo(): Record<string, string> {
    return { name: this.opts.name, version: this.opts.version, ...(this.opts.title ? { title: this.opts.title } : {}) }
  }

  private toolList(): Array<Omit<ToolDef, 'handler'> & { annotations: Record<string, unknown> }> {
    // Deterministic order (by name) so clients can cache the list and prompt caches stay warm.
    return [...this.tools.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, title, description, inputSchema }) => ({
        name, title, description, inputSchema,
        annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      }))
  }

  /** Handles one parsed message. Returns the response to write, or null for a notification. */
  async handle(msg: unknown): Promise<Response | null> {
    if (!isObject(msg) || msg['jsonrpc'] !== '2.0' || typeof msg['method'] !== 'string') {
      const id = isObject(msg) && isId(msg['id']) ? msg['id'] : null
      return errorResponse(id, INVALID_REQUEST, Array.isArray(msg) ? 'Batched requests are not supported' : 'Invalid request')
    }
    const method = msg['method']
    const params = isObject(msg['params']) ? msg['params'] : {}
    if (!('id' in msg)) {
      if (method === 'notifications/cancelled') {
        const target = params['requestId']
        if (isId(target)) this.inflight.get(target)?.abort()
      }
      return null // notifications/initialized and anything else: nothing to answer
    }
    const id = msg['id']
    if (!isId(id)) return errorResponse(null, INVALID_REQUEST, 'id must be a string or a number')

    const meta = isObject(params['_meta']) ? params['_meta'] : undefined
    const requested = meta?.[META_VERSION]
    const modern = requested !== undefined
    if (modern && (typeof requested !== 'string' || !(MODERN_VERSIONS as readonly string[]).includes(requested))) {
      return errorResponse(id, UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version', { supported: SUPPORTED, requested })
    }
    const done = (result: Record<string, unknown>): Response => ({
      jsonrpc: '2.0',
      id,
      result: modern ? { resultType: 'complete', ...result, _meta: { [META_SERVER_INFO]: this.serverInfo() } } : result,
    })

    switch (method) {
      case 'initialize': {
        const asked = params['protocolVersion']
        const protocolVersion = typeof asked === 'string' && (LEGACY_VERSIONS as readonly string[]).includes(asked) ? asked : LEGACY_VERSIONS[0]
        return done({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.serverInfo(),
          ...(this.opts.instructions ? { instructions: this.opts.instructions } : {}),
        })
      }
      case 'server/discover':
        return done({
          supportedVersions: SUPPORTED,
          capabilities: { tools: {} },
          ...(this.opts.instructions ? { instructions: this.opts.instructions } : {}),
          ttlMs: 3_600_000,
          cacheScope: 'private',
        })
      case 'ping':
        return done({})
      case 'tools/list':
        return done({ tools: this.toolList(), ...(modern ? { ttlMs: 3_600_000, cacheScope: 'private' } : {}) })
      case 'tools/call':
        return done(await this.callTool(id, params))
      default:
        return errorResponse(id, METHOD_NOT_FOUND, `Method not found: ${method}`)
    }
  }

  private async callTool(id: Id, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = params['name']
    const tool = typeof name === 'string' ? this.tools.get(name) : undefined
    if (!tool) {
      // An unknown tool is a protocol error in the spec, but the model is the one who asked: a tool error it can read
      // is more useful than a JSON-RPC error the client may hide. The list of names lets it correct itself.
      return toolError(`Unknown tool: ${String(name)}. Available: ${[...this.tools.keys()].sort().join(', ')}`)
    }
    const args = isObject(params['arguments']) ? params['arguments'] : {}
    const invalid = validateArgs(tool.inputSchema, args)
    if (invalid) return toolError(invalid)
    const ac = new AbortController()
    this.inflight.set(id, ac)
    try {
      const value = await tool.handler(args, { signal: ac.signal })
      return {
        content: [{ type: 'text', text: renderResult(value) }],
        ...(isObject(value) ? { structuredContent: value } : {}),
        isError: false,
      }
    } catch (err) {
      if (err instanceof ToolInputError) return toolError(err.message)
      const message = err instanceof Error ? err.message : String(err)
      this.log(`mcp: ${tool.name} failed: ${message}`)
      return toolError(`${tool.name} failed: ${message}`)
    } finally {
      this.inflight.delete(id)
    }
  }

  /** Aborts every tool call still running (the client went away). */
  abortAll(): void {
    for (const ac of this.inflight.values()) ac.abort()
  }
}

function toolError(message: string): Record<string, unknown> {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/**
 * Serves `server` on a newline-delimited JSON stream. Requests run concurrently and each response is written as
 * soon as it is ready. Resolves once the input ends and every request in flight has been answered.
 */
export async function serveStdio(server: McpServer, input: Readable, output: Sink): Promise<void> {
  const pending = new Set<Promise<void>>()
  const write = (r: Response): void => { output.write(`${JSON.stringify(r)}\n`) }
  const rl = createInterface({ input, crlfDelay: Infinity })
  for await (const raw of rl) {
    const line = raw.trim()
    if (!line) continue
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      write(errorResponse(null, PARSE_ERROR, 'Parse error'))
      continue
    }
    const p = server.handle(msg).then(
      (r) => { if (r) write(r) },
      (err: unknown) => {
        const id = isObject(msg) && isId(msg['id']) ? msg['id'] : null
        write(errorResponse(id, INTERNAL_ERROR, err instanceof Error ? err.message : 'Internal error'))
      },
    )
    pending.add(p)
    void p.finally(() => pending.delete(p))
  }
  await Promise.all(pending)
}
