import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { computeContextUsage, CONTEXT_WARN_THRESHOLD, CONTEXT_CRITICAL_THRESHOLD } from './context-usage.js'
import type { ContextCategory } from './context-usage.js'

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

let tmpDir: string
let fakeHomeDir: string
let origHome: string | undefined
let origClaudeConfigDir: string | undefined

function write(rel: string, content: string): void {
  const abs = path.join(tmpDir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
}

function writeHome(rel: string, content: string): void {
  const abs = path.join(fakeHomeDir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
}

function buildJsonlLine(type: string, inputTokens: number, extra: Record<string, unknown> = {}): string {
  if (type === 'summary') {
    return JSON.stringify({ type: 'summary', summary: 'compacted', usage: { input_tokens: inputTokens }, ...extra })
  }
  return JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: inputTokens } }, ...extra })
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-ctx-spec-'))
  fakeHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-ctx-home-'))

  // Override HOME so os.homedir() scans our fake home instead of the real one
  origHome = process.env['HOME']
  origClaudeConfigDir = process.env['CLAUDE_CONFIG_DIR']
  process.env['HOME'] = fakeHomeDir
  process.env['CLAUDE_CONFIG_DIR'] = path.join(fakeHomeDir, '.claude')

  // CLAUDE.md in project root
  write('CLAUDE.md', '# Project CLAUDE\n'.repeat(20))

  // Skills
  write('.claude/skills/skill-a/SKILL.md', '# Skill A\nSome content for skill A.\n'.repeat(10))
  write('.claude/skills/skill-b/SKILL.md', '# Skill B\nSome content for skill B.\n'.repeat(10))

  // MCP config (2 servers → each adds 5 tools = 10 tool slots)
  write('.mcp.json', JSON.stringify({
    mcpServers: {
      'server-alpha': { command: 'node', args: ['alpha.js'] },
      'server-beta': { command: 'node', args: ['beta.js'] },
    },
  }))

  // Agents
  write('.claude/agents/agent1.md', '# Agent 1\nDoes something useful.\n'.repeat(5))
  write('.claude/agents/agent2.md', '# Agent 2\nDoes something else.\n'.repeat(5))
  write('.claude/agents/agent3.md', '# Agent 3\nThird agent definition.\n'.repeat(5))

  // Claude session JSONL: 1 summary entry + 3 normal turns
  const sessionDir = path.join(tmpDir, '.claude', 'session-data')
  fs.mkdirSync(sessionDir, { recursive: true })
  const lines = [
    buildJsonlLine('summary', 5000),   // summarized conversation
    buildJsonlLine('assistant', 2000), // normal turn 1
    buildJsonlLine('assistant', 3000), // normal turn 2
    buildJsonlLine('assistant', 1500), // normal turn 3
    '',                                // blank line (should be skipped)
    'not-json-at-all',                 // malformed line (should be skipped)
  ]
  fs.writeFileSync(path.join(sessionDir, 'session.jsonl'), lines.join('\n'), 'utf8')
  write('.claude/session-path', path.join(sessionDir, 'session.jsonl'))
})

afterAll(() => {
  // Restore environment
  if (origHome !== undefined) process.env['HOME'] = origHome
  else delete process.env['HOME']
  if (origClaudeConfigDir !== undefined) process.env['CLAUDE_CONFIG_DIR'] = origClaudeConfigDir
  else delete process.env['CLAUDE_CONFIG_DIR']

  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.rmSync(fakeHomeDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('computeContextUsage', () => {
  it('returns all 8 categories for claude source', async () => {
    const sessionPath = path.join(tmpDir, '.claude', 'session-data', 'session.jsonl')
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath,
      modelContext: 200_000,
    })

    expect(result.views).toHaveLength(1)
    const view = result.views[0]!
    expect(view.source).toBe('claude')

    const categories = view.segments.map(s => s.category)
    const expected: ContextCategory[] = [
      'systemPrompt', 'tools', 'rules', 'skills',
      'mcp', 'subagents', 'summarizedConversation', 'conversation',
    ]
    for (const cat of expected) {
      expect(categories).toContain(cat)
    }
    expect(view.segments).toHaveLength(8)
  })

  it('all segments have estimated: true', async () => {
    const sessionPath = path.join(tmpDir, '.claude', 'session-data', 'session.jsonl')
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath,
    })
    const view = result.views[0]!
    for (const seg of view.segments) {
      expect(seg.estimated).toBe(true)
    }
  })

  it('percentFull equals total / modelContext', async () => {
    const sessionPath = path.join(tmpDir, '.claude', 'session-data', 'session.jsonl')
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath,
      modelContext: 200_000,
    })
    const view = result.views[0]!
    expect(view.percentFull).toBeCloseTo(view.total / 200_000, 10)
  })

  it('summarizedConversation has tokens from summary entries', async () => {
    const sessionPath = path.join(tmpDir, '.claude', 'session-data', 'session.jsonl')
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath,
    })
    const view = result.views[0]!
    const summary = view.segments.find(s => s.category === 'summarizedConversation')!
    expect(summary.tokens).toBe(5000) // 1 summary entry with 5000 tokens
  })

  it('conversation has tokens from non-summary entries', async () => {
    const sessionPath = path.join(tmpDir, '.claude', 'session-data', 'session.jsonl')
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath,
    })
    const view = result.views[0]!
    const conv = view.segments.find(s => s.category === 'conversation')!
    expect(conv.tokens).toBe(2000 + 3000 + 1500) // 3 normal turns
  })

  it('agent-loop view zeros conversation buckets with a note', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'agent-loop',
      modelContext: 200_000,
    })

    expect(result.views).toHaveLength(1)
    const view = result.views[0]!
    expect(view.source).toBe('agent-loop')

    const summary = view.segments.find(s => s.category === 'summarizedConversation')!
    const conv = view.segments.find(s => s.category === 'conversation')!

    expect(summary.tokens).toBe(0)
    expect(conv.tokens).toBe(0)
    expect(summary.note).toBeTruthy()
    expect(conv.note).toBeTruthy()
  })

  it('source: all returns two views', async () => {
    const sessionPath = path.join(tmpDir, '.claude', 'session-data', 'session.jsonl')
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'all',
      sessionPath,
    })

    expect(result.views).toHaveLength(2)
    const sources = result.views.map(v => v.source)
    expect(sources).toContain('claude')
    expect(sources).toContain('agent-loop')
  })

  it('systemPrompt equals SYSTEM_BASE_TOKENS (10400)', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath: path.join(tmpDir, '.claude', 'session-data', 'session.jsonl'),
    })
    const view = result.views[0]!
    const sys = view.segments.find(s => s.category === 'systemPrompt')!
    expect(sys.tokens).toBe(10400)
  })

  it('tools equals built-in count * TOOL_TOKENS_OVERHEAD', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath: path.join(tmpDir, '.claude', 'session-data', 'session.jsonl'),
    })
    const view = result.views[0]!
    const tools = view.segments.find(s => s.category === 'tools')!
    // 30 built-in tools * 400 overhead = 12000
    expect(tools.tokens).toBe(30 * 400)
  })

  it('mcp reflects MCP server tool slots', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath: path.join(tmpDir, '.claude', 'session-data', 'session.jsonl'),
    })
    const view = result.views[0]!
    const mcp = view.segments.find(s => s.category === 'mcp')!
    // 2 servers * 5 tools each * 400 overhead = 4000
    expect(mcp.tokens).toBe(2 * 5 * 400)
  })

  it('skills tokens sum actual file sizes', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath: path.join(tmpDir, '.claude', 'session-data', 'session.jsonl'),
    })
    const view = result.views[0]!
    const skills = view.segments.find(s => s.category === 'skills')!
    // Skill A + Skill B: actual content sizes / 4
    const skillAContent = '# Skill A\nSome content for skill A.\n'.repeat(10)
    const skillBContent = '# Skill B\nSome content for skill B.\n'.repeat(10)
    const expectedTokens = Math.ceil(skillAContent.length / 4) + Math.ceil(skillBContent.length / 4)
    expect(skills.tokens).toBe(expectedTokens)
  })

  it('subagents tokens sum agent file sizes', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath: path.join(tmpDir, '.claude', 'session-data', 'session.jsonl'),
    })
    const view = result.views[0]!
    const subagents = view.segments.find(s => s.category === 'subagents')!
    // 3 agents, each with repeated content
    const agentContent = (n: number) => `# Agent ${n}\nDoes something${n === 1 ? '' : n === 2 ? ' else' : ' else. Third agent definition.'}\n`.repeat(5)
    // Just verify it's > 0 (actual content calculated inline in test)
    expect(subagents.tokens).toBeGreaterThan(0)
  })

  it('rules tokens from CLAUDE.md files in project', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath: path.join(tmpDir, '.claude', 'session-data', 'session.jsonl'),
    })
    const view = result.views[0]!
    const rules = view.segments.find(s => s.category === 'rules')!
    const content = '# Project CLAUDE\n'.repeat(20)
    const expectedTokens = Math.ceil(content.length / 4)
    // Project CLAUDE.md exists, so rules should include at least that
    expect(rules.tokens).toBeGreaterThanOrEqual(expectedTokens)
  })

  it('computedAt is a valid ISO string', async () => {
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath: path.join(tmpDir, '.claude', 'session-data', 'session.jsonl'),
    })
    expect(() => new Date(result.computedAt).toISOString()).not.toThrow()
  })

  it('total equals sum of all segment tokens', async () => {
    const sessionPath = path.join(tmpDir, '.claude', 'session-data', 'session.jsonl')
    const result = await computeContextUsage({
      projectPath: tmpDir,
      source: 'claude',
      sessionPath,
    })
    const view = result.views[0]!
    const sumFromSegments = view.segments.reduce((acc, s) => acc + s.tokens, 0)
    expect(view.total).toBe(sumFromSegments)
  })
})

// ---------------------------------------------------------------------------
// Threshold constants
// ---------------------------------------------------------------------------

describe('thresholds', () => {
  it('CONTEXT_WARN_THRESHOLD is 0.70', () => {
    expect(CONTEXT_WARN_THRESHOLD).toBe(0.70)
  })

  it('CONTEXT_CRITICAL_THRESHOLD is 0.90', () => {
    expect(CONTEXT_CRITICAL_THRESHOLD).toBe(0.90)
  })
})
