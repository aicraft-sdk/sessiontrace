import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { scanProjectDirs } from './claude.js'
import { calculateCost } from '../models.js'

// Transcript lines shaped like Claude Code 2.1 writes them: one line per content block of a response, each repeating
// the usage; API errors as `<synthetic>` messages; subagents in `<session>/subagents/agent-<id>.jsonl`.
const SID = '11111111-2222-4333-8444-555555555555'
const MODEL = 'claude-opus-4-7'

type Usage = { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number; cache_creation?: Record<string, number> }
const usage = (o: number, cc = 0, h1 = 0): Usage => ({
  input_tokens: 3, output_tokens: o, cache_creation_input_tokens: cc, cache_read_input_tokens: 1000,
  cache_creation: { ephemeral_1h_input_tokens: h1, ephemeral_5m_input_tokens: cc - h1 },
})
let n = 0
const ts = (): string => `2026-12-15T10:00:${String(n++).padStart(2, '0')}.000Z`
const user = (text: string, extra: Record<string, unknown> = {}): object => ({ type: 'user', sessionId: SID, timestamp: ts(), message: { role: 'user', content: text }, ...extra })
const assistant = (id: string, content: object[], u: Usage, model = MODEL, extra: Record<string, unknown> = {}): object => ({
  type: 'assistant', sessionId: SID, timestamp: ts(), message: { id, type: 'message', role: 'assistant', model, content, usage: u }, ...extra,
})
const toolUse = (name: string, input: object = {}): object => ({ type: 'tool_use', id: `toolu_${name}_${n}`, name, input })
const jsonl = (lines: object[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n'

let root: string
let projectDir: string
beforeEach(() => {
  n = 0
  root = mkdtempSync(join(tmpdir(), 'st-claude-accuracy-'))
  projectDir = join(root, '-work-app')
  mkdirSync(projectDir, { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

async function scan() {
  const projects = await scanProjectDirs([{ path: projectDir, name: '-work-app' }], new Set())
  expect(projects).toHaveLength(1)
  return projects[0]!
}

describe('Claude transcript accuracy', () => {
  it('keeps the tools of every line of a streamed response and its largest usage, counting it once', async () => {
    writeFileSync(join(projectDir, `${SID}.jsonl`), jsonl([
      user('fix the test'),
      assistant('msg_1', [{ type: 'thinking', thinking: 'hm' }], usage(12)),
      assistant('msg_1', [toolUse('Read', { file_path: '/a.ts' })], usage(120)),
      assistant('msg_1', [toolUse('Bash', { command: 'npm test' })], usage(150)),
    ]))
    const session = (await scan()).sessions[0]!
    expect(session.apiCalls).toBe(1)
    expect(session.totalOutputTokens).toBe(150)
    expect(Object.keys(session.toolBreakdown).sort()).toEqual(['Bash', 'Read'])
    expect(session.bashBreakdown['npm']?.calls).toBe(1)
    expect(session.totalCostUSD).toBeCloseTo(calculateCost(MODEL, 3, 150, 0, 1000, 0), 10)
  })

  it('does not count an API error message as a model call', async () => {
    writeFileSync(join(projectDir, `${SID}.jsonl`), jsonl([
      user('hi'),
      assistant('msg_ok', [{ type: 'text', text: 'hello' }], usage(10)),
      assistant('msg_err', [{ type: 'text', text: 'API Error: 529 overloaded' }], { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, '<synthetic>', { isApiErrorMessage: true }),
    ]))
    const session = (await scan()).sessions[0]!
    expect(session.apiCalls).toBe(1)
    expect(Object.keys(session.modelBreakdown)).toEqual(['Opus 4.7'])
  })

  it('prices 1-hour cache writes at 2x input and 5-minute writes at the cache-write rate', async () => {
    writeFileSync(join(projectDir, `${SID}.jsonl`), jsonl([
      user('hi'),
      assistant('msg_1', [{ type: 'text', text: 'ok' }], usage(10, 10_000, 8_000)),
    ]))
    const session = (await scan()).sessions[0]!
    // Opus 4.7: input $5/M, cache write (5m) $6.25/M, 1h write = 2 x input = $10/M, read $0.50/M, output $25/M.
    const expected = 3 * 5e-6 + 10 * 25e-6 + 2_000 * 6.25e-6 + 8_000 * 10e-6 + 1000 * 0.5e-6
    expect(session.totalCostUSD).toBeCloseTo(expected, 10)
    expect(calculateCost(MODEL, 0, 0, 100, 0, 0, 'standard', 500)).toBeCloseTo(100 * 10e-6, 12) // clamped to the total
  })

  it("counts a subagent's transcript in the session that spawned it, not as a session of its own", async () => {
    writeFileSync(join(projectDir, `${SID}.jsonl`), jsonl([
      user('find it'),
      assistant('msg_main', [toolUse('Agent', { subagent_type: 'Explore' })], usage(20)),
    ]))
    mkdirSync(join(projectDir, SID, 'subagents'), { recursive: true })
    writeFileSync(join(projectDir, SID, 'subagents', 'agent-a1b2c3.jsonl'), jsonl([
      user('Find where tokens are validated', { isSidechain: true, agentId: 'a1b2c3' }),
      assistant('msg_sub', [toolUse('Grep', { pattern: 'x' })], usage(30), 'claude-haiku-4-5', { isSidechain: true, agentId: 'a1b2c3' }),
    ]))
    const project = await scan()
    expect(project.sessions.map((s) => s.sessionId)).toEqual([SID])
    const session = project.sessions[0]!
    expect(session.apiCalls).toBe(2)
    expect(Object.keys(session.modelBreakdown).sort()).toEqual(['Haiku 4.5', 'Opus 4.7'])
    expect(Object.keys(session.toolBreakdown).sort()).toEqual(['Agent', 'Grep'])
  })

  it('keeps a subagent directory whose main transcript is gone, under the session id', async () => {
    mkdirSync(join(projectDir, SID, 'subagents'), { recursive: true })
    writeFileSync(join(projectDir, SID, 'subagents', 'agent-a1.jsonl'), jsonl([
      user('sub', { isSidechain: true }),
      assistant('msg_sub', [{ type: 'text', text: 'ok' }], usage(5), MODEL, { isSidechain: true }),
    ]))
    expect((await scan()).sessions.map((s) => s.sessionId)).toEqual([SID])
  })

  it('still drops a message another transcript already counted (a resumed session copies earlier messages)', async () => {
    const shared = assistant('msg_shared', [{ type: 'text', text: 'ok' }], usage(10))
    writeFileSync(join(projectDir, `${SID}.jsonl`), jsonl([user('a'), shared]))
    writeFileSync(join(projectDir, '22222222-2222-4333-8444-555555555555.jsonl'), jsonl([user('a'), shared, assistant('msg_new', [{ type: 'text', text: 'more' }], usage(7))]))
    const project = await scan()
    expect(project.totalApiCalls).toBe(2)
  })
})
