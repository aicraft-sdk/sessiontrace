// Per-step cost for the Context Timeline comes from the transcript, priced by the tracker's parser, so the steps add up
// to the session total the Token Tracker, the menu bar and `sessiontrace mcp` show.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { attributeCallCosts, findSessionTranscripts, loadSessionCalls, sessionCost, SESSION_ROOT, type CallCost } from './session-cost.js'
import { buildCostPayload, buildAnomaliesPayload } from './server-cost.js'
import { synthesizeSessionFile } from './synthesize.js'
import { parseSessionFiles } from '../parser/claude.js'
import { engineDeps } from '../commands/mcp.js'
import type { TimelineEvent } from './types.js'

const SID = 'aaaaaaaa-1111-2222-3333-444444444444'
const PROJECT = '-work-demo'
const usage = (output: number) => ({ input_tokens: 1000, output_tokens: output, cache_read_input_tokens: 20000, cache_creation_input_tokens: 4000 })
const line = (o: Record<string, unknown>): string => JSON.stringify({ sessionId: SID, cwd: '/work/demo', ...o })

// One prompt; a call streamed as three lines (text, then two tool_use blocks, the last with the final output count);
// both tool results, one failed; then a final answer with no tool. A subagent transcript adds one call with one tool.
const MAIN = [
  line({ type: 'user', uuid: 'u1', timestamp: '2026-12-10T10:00:00.000Z', message: { role: 'user', content: 'run the tests' } }),
  line({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-10T10:00:01.000Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-6', usage: usage(10), content: [{ type: 'text', text: 'Running.' }] } }),
  line({ type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-12-10T10:00:02.000Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-6', usage: usage(10), content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pnpm test' } }] } }),
  line({ type: 'assistant', uuid: 'a3', parentUuid: 'a2', timestamp: '2026-12-10T10:00:03.000Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-6', usage: usage(300), content: [{ type: 'tool_use', id: 'tu_2', name: 'Read', input: { file_path: '/work/demo/a.ts' } }] } }),
  line({ type: 'user', uuid: 'r1', parentUuid: 'a2', timestamp: '2026-12-10T10:00:10.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'FAIL 2 tests', is_error: true }] } }),
  line({ type: 'user', uuid: 'r2', parentUuid: 'a3', timestamp: '2026-12-10T10:00:11.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'export const a = 1' }] } }),
  line({ type: 'assistant', uuid: 'a4', parentUuid: 'r2', timestamp: '2026-12-10T10:00:20.000Z', message: { id: 'msg_2', role: 'assistant', model: 'claude-sonnet-4-6', usage: usage(500), content: [{ type: 'text', text: 'Two tests fail.' }] } }),
].join('\n') + '\n'

const SUB = [
  line({ type: 'user', uuid: 's0', isSidechain: true, agentId: 'abc', timestamp: '2026-12-10T10:00:04.000Z', message: { role: 'user', content: 'look around' } }),
  line({ type: 'assistant', uuid: 's1', parentUuid: 's0', isSidechain: true, agentId: 'abc', timestamp: '2026-12-10T10:00:05.000Z', message: { id: 'msg_3', role: 'assistant', model: 'claude-haiku-4-5', usage: usage(50), content: [{ type: 'tool_use', id: 'tu_3', name: 'Grep', input: { pattern: 'x' } }] } }),
].join('\n') + '\n'

let root: string
let mainFile: string
let subFile: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'st-session-cost-'))
  const dir = join(root, 'projects', PROJECT)
  await mkdir(join(dir, SID, 'subagents'), { recursive: true })
  mainFile = join(dir, `${SID}.jsonl`)
  subFile = join(dir, SID, 'subagents', 'agent-abc.jsonl')
  await writeFile(mainFile, MAIN)
  await writeFile(subFile, SUB)
  vi.stubEnv('CLAUDE_CONFIG_DIR', root)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

const trackerTotal = async (): Promise<number> => {
  const summary = await parseSessionFiles(SID, [mainFile, subFile], PROJECT, new Set())
  return summary!.totalCostUSD
}

const scannerOf = (events: TimelineEvent[]) => ({ timeline: async () => events })
const transcriptEvents = async (): Promise<TimelineEvent[]> => [
  ...await synthesizeSessionFile(mainFile, PROJECT),
  ...await synthesizeSessionFile(subFile, PROJECT),
]

describe('findSessionTranscripts', () => {
  it('finds the session transcript and its subagents', async () => {
    expect(await findSessionTranscripts(SID)).toEqual([mainFile, subFile])
  })

  it('finds nothing for an unknown or unsafe id', async () => {
    expect(await findSessionTranscripts('bbbbbbbb-0000-0000-0000-000000000000')).toEqual([])
    expect(await findSessionTranscripts('../projects')).toEqual([])
  })
})

describe('step costs from the transcript', () => {
  it('keeps one call per message, with every streamed line’s tool ids', async () => {
    const calls = await loadSessionCalls([mainFile, subFile])
    expect(calls.map((c) => c.toolUseIds)).toEqual([['tu_1', 'tu_2'], [], ['tu_3']])
    expect(calls[0]!.tokensOut).toBe(300)
  })

  it('splits a call across the tools it issued and puts replies without a tool in session-root', () => {
    const calls: CallCost[] = [
      { toolUseIds: ['a', 'b'], costUSD: 0.2, tokensIn: 10, tokensOut: 20, cacheRead: 0, cacheWrite: 0, model: 'm' },
      { toolUseIds: [], costUSD: 0.05, tokensIn: 1, tokensOut: 2, cacheRead: 0, cacheWrite: 0, model: 'm' },
    ]
    const map = attributeCallCosts(calls)
    expect(map.get('a')!.costUSD).toBeCloseTo(0.1)
    expect(map.get('b')!.tokensOut).toBe(10)
    expect(map.get(SESSION_ROOT)!.costUSD).toBeCloseTo(0.05)
  })

  it('adds up to the session total the tracker parses', async () => {
    const cost = await sessionCost(SID, [])
    const steps = [...cost.costMap.values()].reduce((s, e) => s + e.costUSD, 0)
    const tracker = await trackerTotal()
    expect(tracker).toBeGreaterThan(0)
    expect(cost.source).toBe('transcript')
    expect(cost.totalUSD).toBeCloseTo(tracker, 10)
    expect(steps).toBeCloseTo(tracker, 10)
  })
})

describe('/api/cost.json', () => {
  it('prices a Claude session from its transcript, with the tracker’s total', async () => {
    const p = await buildCostPayload(SID, scannerOf(await transcriptEvents()))
    expect(p.reason).toBe('ok')
    expect(p.found).toBe(true)
    expect(p.source).toBe('transcript')
    expect(p.totalUSD).toBeCloseTo(await trackerTotal(), 10)
    expect(p.nodes.map((n) => n.toolUseId).sort()).toEqual(['session-root', 'tu_1', 'tu_2', 'tu_3'])
    expect(p.top10.find((t) => t.toolUseId === 'tu_1')?.toolName).toBe('Bash')
  })

  it('falls back to hook token counts when there is no transcript (Cursor hooks)', async () => {
    const events: TimelineEvent[] = [
      { ts: '2026-12-10T10:00:00Z', sessionId: 'cur-1', projectId: 'p', cwd: '/p', hookType: 'PreToolUse', toolUseId: 't1', toolName: 'Shell' },
      { ts: '2026-12-10T10:00:01Z', sessionId: 'cur-1', projectId: 'p', cwd: '/p', hookType: 'PostToolUse', toolUseId: 't1', tokens: { input: 1000, output: 100 } },
    ]
    const p = await buildCostPayload('cur-1', scannerOf(events), { findTranscripts: async () => [], loadCalls: async () => [] })
    expect(p.source).toBe('hooks')
    expect(p.reason).toBe('ok')
    expect(p.totalUSD).toBeGreaterThan(0)
  })

  it('says no-token-data, not reindex, when events carry no usage and there is no transcript', async () => {
    const events: TimelineEvent[] = [{ ts: '2026-12-10T10:00:00Z', sessionId: 'x', projectId: 'p', cwd: '/p', hookType: 'PreToolUse', toolUseId: 't1' }]
    const p = await buildCostPayload('x', scannerOf(events), { findTranscripts: async () => [], loadCalls: async () => [] })
    expect(p.reason).toBe('no-token-data')
    expect(p.found).toBe(false)
  })
})

describe('anomalies use the same events and step costs', () => {
  it('/api/anomalies.json sees the failed tool call from the transcript', async () => {
    const p = await buildAnomaliesPayload(SID, scannerOf(await transcriptEvents()))
    expect(p.counts['error_tool']).toBe(1)
  })

  it('sessiontrace mcp flags the same anomalies as the timeline', async () => {
    const events = await transcriptEvents()
    const fromMcp = await engineDeps(null).anomalies(events, SID)
    const fromTimeline = await buildAnomaliesPayload(SID, scannerOf(events))
    expect(fromMcp).toEqual(fromTimeline.anomalies)
  })
})
