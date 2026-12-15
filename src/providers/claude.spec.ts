import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

// The claude provider reads from CLAUDE_CONFIG_DIR (env) or ~/.claude
// We redirect it to a temp fixture directory via the env var.
import { claude } from './claude.js'
import { parseAllSessions } from '../parser.js'

let tmpDir: string

// Each test uses a unique date range to avoid hitting the module-level
// session cache inside parseAllSessions (cache key = range + provider filter).
let testEpoch = 0

beforeEach(async () => {
  testEpoch++
  tmpDir = await mkdtemp(join(tmpdir(), 'claude-test-'))
  // Create a minimal ~/.claude/projects structure inside tmpDir
  await mkdir(join(tmpDir, 'projects'), { recursive: true })
  process.env['CLAUDE_CONFIG_DIR'] = tmpDir
})

afterEach(async () => {
  delete process.env['CLAUDE_CONFIG_DIR']
  await rm(tmpDir, { recursive: true, force: true })
})

async function writeSession(projectDir: string, filename: string, lines: string[]) {
  await mkdir(projectDir, { recursive: true })
  const filePath = join(projectDir, filename)
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

function assistantLine(opts: {
  msgId?: string
  model?: string
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  webSearchRequests?: number
  sessionId?: string
  timestamp?: string
}) {
  return JSON.stringify({
    type: 'assistant',
    sessionId: opts.sessionId ?? 'sess-001',
    timestamp: opts.timestamp ?? '2026-04-14T10:00:05Z',
    message: {
      id: opts.msgId ?? 'msg-001',
      type: 'message',
      role: 'assistant',
      model: opts.model ?? 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: opts.inputTokens ?? 100,
        output_tokens: opts.outputTokens ?? 50,
        ...(opts.cacheReadInputTokens !== undefined ? { cache_read_input_tokens: opts.cacheReadInputTokens } : {}),
        ...(opts.cacheCreationInputTokens !== undefined ? { cache_creation_input_tokens: opts.cacheCreationInputTokens } : {}),
        ...(opts.webSearchRequests !== undefined
          ? { server_tool_use: { web_search_requests: opts.webSearchRequests } }
          : {}),
      },
    },
  })
}

function userLine(text: string, sessionId?: string, timestamp?: string) {
  return JSON.stringify({
    type: 'user',
    sessionId: sessionId ?? 'sess-001',
    timestamp: timestamp ?? '2026-04-14T10:00:00Z',
    message: { role: 'user', content: text },
  })
}

describe('claude provider - session discovery', () => {
  it('discovers project directories under the projects folder', async () => {
    await mkdir(join(tmpDir, 'projects', 'my-project'), { recursive: true })
    await mkdir(join(tmpDir, 'projects', 'other-project'), { recursive: true })

    const sessions = await claude.discoverSessions()

    const projects = sessions.map(s => s.project)
    expect(projects).toContain('my-project')
    expect(projects).toContain('other-project')
    expect(sessions.every(s => s.provider === 'claude')).toBe(true)
  })

  it('returns empty array when projects directory does not exist', async () => {
    // Remove the projects dir we created in beforeEach
    await rm(join(tmpDir, 'projects'), { recursive: true, force: true })

    const sessions = await claude.discoverSessions()

    // discoverSessions shouldn't throw; it returns whatever desktop dirs exist too
    // We only care that it did not crash and returned an array
    expect(Array.isArray(sessions)).toBe(true)
  })

  it('sets path to the project directory and provider to claude', async () => {
    const projectDir = join(tmpDir, 'projects', 'alpha-project')
    await mkdir(projectDir, { recursive: true })

    const sessions = await claude.discoverSessions()

    const found = sessions.find(s => s.project === 'alpha-project')
    expect(found).toBeDefined()
    expect(found!.path).toBe(projectDir)
    expect(found!.provider).toBe('claude')
  })
})

describe('claude provider - parseApiCall parsing via pipeline', () => {
  // All three parsing scenarios run in a single test to avoid session-cache
  // key collisions (parseAllSessions caches per date-range+filter key; calling
  // the same key multiple times in one test run returns stale results for the
  // wrong tmpDir).
  it('parses cache_read_input_tokens, web_search_requests, and full ParsedApiCall shape', async () => {
    // --- cache_read_input_tokens ---
    const cacheDir = join(tmpDir, 'projects', 'cache-test')
    await writeSession(cacheDir, 'sess-cache.jsonl', [
      userLine('do something', 'sess-cache', '2026-04-14T10:00:00Z'),
      assistantLine({
        msgId: 'msg-cache-1',
        sessionId: 'sess-cache',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 250,
        timestamp: '2026-04-14T10:00:05Z',
      }),
    ])

    // --- web_search_requests ---
    const searchDir = join(tmpDir, 'projects', 'search-test')
    await writeSession(searchDir, 'sess-search.jsonl', [
      userLine('search for things', 'sess-search', '2026-04-14T11:00:00Z'),
      assistantLine({
        msgId: 'msg-search-1',
        sessionId: 'sess-search',
        inputTokens: 200,
        outputTokens: 80,
        webSearchRequests: 3,
        timestamp: '2026-04-14T11:00:05Z',
      }),
    ])

    // --- full shape ---
    const shapeDir = join(tmpDir, 'projects', 'shape-test')
    await writeSession(shapeDir, 'sess-shape.jsonl', [
      userLine('test shape', 'sess-shape', '2026-04-14T12:00:00Z'),
      assistantLine({
        msgId: 'msg-shape-1',
        sessionId: 'sess-shape',
        model: 'claude-sonnet-4-5',
        inputTokens: 150,
        outputTokens: 60,
        cacheReadInputTokens: 40,
        cacheCreationInputTokens: 10,
        timestamp: '2026-04-14T12:00:05Z',
      }),
    ])

    // Use a unique date range per test epoch to avoid the module-level cache
    const start = new Date(`2026-04-1${testEpoch}T00:00:00Z`)
    const end = new Date(`2026-04-1${testEpoch}T23:59:59Z`)
    const projects = await parseAllSessions({ start, end }, 'claude')

    // Assertions: cache_read_input_tokens
    const cacheProject = projects.find(p => p.project === 'cache-test')
    expect(cacheProject).toBeDefined()
    const cacheSession = cacheProject!.sessions[0]!
    expect(cacheSession.totalCacheReadTokens).toBe(250)

    // Assertions: web_search_requests
    const searchProject = projects.find(p => p.project === 'search-test')
    expect(searchProject).toBeDefined()
    const searchSession = searchProject!.sessions[0]!
    expect(searchSession.turns.length).toBeGreaterThan(0)
    const searchCall = searchSession.turns[0]!.assistantCalls[0]!
    expect(searchCall.usage.webSearchRequests).toBe(3)

    // Assertions: full ParsedApiCall shape
    const shapeProject = projects.find(p => p.project === 'shape-test')
    expect(shapeProject).toBeDefined()
    const shapeSession = shapeProject!.sessions[0]!
    const call = shapeSession.turns[0]!.assistantCalls[0]!
    expect(call.provider).toBe('claude')
    expect(call.model).toBe('claude-sonnet-4-5')
    expect(call.usage.inputTokens).toBe(150)
    expect(call.usage.outputTokens).toBe(60)
    expect(call.usage.cacheReadInputTokens).toBe(40)
    expect(call.usage.cacheCreationInputTokens).toBe(10)
    expect(call.costUSD).toBeGreaterThan(0)
    expect(typeof call.deduplicationKey).toBe('string')
    expect(call.deduplicationKey.length).toBeGreaterThan(0)
  })
})

describe('claude provider - model display names', () => {
  it('keeps the table names and reads newer ids by family and version', () => {
    expect(claude.modelDisplayName('claude-opus-4-6-20260205')).toBe('Opus 4.6')
    expect(claude.modelDisplayName('claude-sonnet-5-5')).toBe('Sonnet 5.5')
    expect(claude.modelDisplayName('claude-fable-5-2@anthropic')).toBe('Fable 5.2')
    expect(claude.modelDisplayName('<synthetic>')).toBe('<synthetic>')
  })
})
