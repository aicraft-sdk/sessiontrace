import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

import { readSessionFile, warn } from './fs-utils.js'
import { TOKEN_CONSTANTS, estimateTokens as sharedEstimateTokens } from './token-constants.js'

// Re-exported so context-budget.ts (and the reconciliation test) can prove
// both estimators resolve to the exact same constants object, not a local
// copy. See token-constants.ts for the full rationale.
export { TOKEN_CONSTANTS }

// ---------------------------------------------------------------------------
// Threshold constants (exported for use in context command + top TUI)
// ---------------------------------------------------------------------------

export const CONTEXT_WARN_THRESHOLD = 0.70
export const CONTEXT_CRITICAL_THRESHOLD = 0.90

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ContextCategory =
  | 'systemPrompt'
  | 'tools'
  | 'rules'
  | 'skills'
  | 'mcp'
  | 'subagents'
  | 'summarizedConversation'
  | 'conversation'

export type ContextSource = 'claude' | 'agent-loop' | 'all'

export interface ContextSegment {
  category: ContextCategory
  tokens: number
  count?: number
  files?: Array<{ name: string; tokens: number }>
  estimated: boolean
  note?: string
}

export interface ContextUsageView {
  source: ContextSource
  sessionPath?: string
  segments: ContextSegment[]
  total: number
  modelContext: number
  percentFull: number
}

export interface ContextUsage {
  views: ContextUsageView[]
  computedAt: string
  projectPath?: string
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// Exported so other modules (e.g. optimize/settings-advisor.ts) reuse the same
// per-char token estimate instead of re-declaring their own conversion. Now a
// thin re-export of the shared implementation in token-constants.ts.
export const estimateTokens = sharedEstimateTokens

async function readConfigFile(filePath: string): Promise<Record<string, unknown> | null> {
  if (!fs.existsSync(filePath)) return null
  const raw = await readSessionFile(filePath)
  if (raw === null) return null
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Category: systemPrompt
// ---------------------------------------------------------------------------

function buildSystemPromptSegment(): ContextSegment {
  return {
    category: 'systemPrompt',
    tokens: TOKEN_CONSTANTS.systemBaseTokens,
    estimated: true,
  }
}

// ---------------------------------------------------------------------------
// Category: tools (built-in)
// ---------------------------------------------------------------------------

function buildToolsSegment(): ContextSegment {
  return {
    category: 'tools',
    tokens: TOKEN_CONSTANTS.builtInToolCount * TOKEN_CONSTANTS.toolTokensOverhead,
    count: TOKEN_CONSTANTS.builtInToolCount,
    estimated: true,
  }
}

// ---------------------------------------------------------------------------
// Home-dir resolution (respects CLAUDE_CONFIG_DIR for testability)
// ---------------------------------------------------------------------------

function getClaudeConfigDir(): string {
  return process.env['CLAUDE_CONFIG_DIR'] ?? path.join(os.homedir(), '.claude')
}

// ---------------------------------------------------------------------------
// Category: rules (CLAUDE.md files)
// ---------------------------------------------------------------------------

async function buildRulesSegment(projectPath?: string): Promise<ContextSegment> {
  const claudeDir = getClaudeConfigDir()
  const candidates: Array<{ filePath: string; name: string }> = [
    { filePath: path.join(claudeDir, 'CLAUDE.md'), name: '~/.claude/CLAUDE.md' },
  ]

  if (projectPath) {
    candidates.push({ filePath: path.join(projectPath, 'CLAUDE.md'), name: 'CLAUDE.md' })
    candidates.push({ filePath: path.join(projectPath, '.claude', 'CLAUDE.md'), name: '.claude/CLAUDE.md' })
    candidates.push({ filePath: path.join(projectPath, 'CLAUDE.local.md'), name: 'CLAUDE.local.md' })
  }

  const files: Array<{ name: string; tokens: number }> = []
  for (const { filePath, name } of candidates) {
    if (!fs.existsSync(filePath)) continue
    const content = await readSessionFile(filePath)
    if (content === null) continue
    files.push({ name, tokens: estimateTokens(content) })
  }

  const tokens = files.reduce((sum, f) => sum + f.tokens, 0)
  return { category: 'rules', tokens, count: files.length, files, estimated: true }
}

// ---------------------------------------------------------------------------
// Category: skills
// ---------------------------------------------------------------------------

async function buildSkillsSegment(projectPath?: string): Promise<ContextSegment> {
  const claudeDir = getClaudeConfigDir()
  const dirs = [path.join(claudeDir, 'skills')]
  if (projectPath) dirs.push(path.join(projectPath, '.claude', 'skills'))

  const files: Array<{ name: string; tokens: number }> = []

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    let entries: string[]
    try {
      entries = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      const skillFile = path.join(dir, entry, 'SKILL.md')
      if (!fs.existsSync(skillFile)) continue
      const content = await readSessionFile(skillFile)
      if (content === null) continue
      files.push({ name: path.join(dir, entry, 'SKILL.md'), tokens: estimateTokens(content) })
    }
  }

  const tokens = files.reduce((sum, f) => sum + f.tokens, 0)
  return { category: 'skills', tokens, count: files.length, files, estimated: true }
}

// ---------------------------------------------------------------------------
// Category: mcp
// ---------------------------------------------------------------------------

async function buildMcpSegment(projectPath?: string): Promise<ContextSegment> {
  const claudeDir = getClaudeConfigDir()
  const configPaths = [
    path.join(claudeDir, 'settings.json'),
    path.join(claudeDir, 'settings.local.json'),
  ]
  if (projectPath) {
    configPaths.push(path.join(projectPath, '.mcp.json'))
    configPaths.push(path.join(projectPath, '.claude', 'settings.json'))
    configPaths.push(path.join(projectPath, '.claude', 'settings.local.json'))
  }

  const servers = new Set<string>()
  let toolCount = 0

  for (const p of configPaths) {
    const config = await readConfigFile(p)
    if (!config) continue
    const mcpServers = (config['mcpServers'] ?? {}) as Record<string, unknown>
    for (const name of Object.keys(mcpServers)) {
      if (servers.has(name)) continue
      servers.add(name)
      toolCount += TOKEN_CONSTANTS.mcpToolsPerServer
    }
  }

  return {
    category: 'mcp',
    tokens: toolCount * TOKEN_CONSTANTS.toolTokensOverhead,
    count: toolCount,
    estimated: true,
  }
}

// ---------------------------------------------------------------------------
// Category: subagents
// ---------------------------------------------------------------------------

async function buildSubagentsSegment(projectPath?: string): Promise<ContextSegment> {
  const claudeDir = getClaudeConfigDir()
  const dirs = [path.join(claudeDir, 'agents')]
  if (projectPath) dirs.push(path.join(projectPath, '.claude', 'agents'))

  const files: Array<{ name: string; tokens: number }> = []

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    let entries: string[]
    try {
      entries = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.endsWith('.md')) continue
      const agentFile = path.join(dir, entry)
      const content = await readSessionFile(agentFile)
      if (content === null) continue
      files.push({ name: entry, tokens: estimateTokens(content) })
    }
  }

  const tokens = files.reduce((sum, f) => sum + f.tokens, 0)
  return { category: 'subagents', tokens, count: files.length, files, estimated: true }
}

// ---------------------------------------------------------------------------
// Claude session JSONL parsing
// ---------------------------------------------------------------------------

interface SessionTokens {
  summarized: number
  conversation: number
  sessionPath: string | undefined
}

interface LatestSession {
  filePath: string
  mtime: number
}

function scanForLatestJsonl(dir: string, best: LatestSession | null): LatestSession | null {
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return best
  }
  let result = best
  for (const entry of entries) {
    const full = path.join(dir, entry)
    let st: fs.Stats
    try {
      st = fs.lstatSync(full)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      result = scanForLatestJsonl(full, result)
    } else if (entry.endsWith('.jsonl')) {
      if (!result || st.mtimeMs > result.mtime) {
        result = { filePath: full, mtime: st.mtimeMs }
      }
    }
  }
  return result
}

async function findLatestClaudeSession(): Promise<string | null> {
  const claudeDir = getClaudeConfigDir()
  const projectsDir = path.join(claudeDir, 'projects')
  if (!fs.existsSync(projectsDir)) return null
  const found = scanForLatestJsonl(projectsDir, null)
  return found ? found.filePath : null
}

async function parseClaudeSession(sessionPath: string): Promise<SessionTokens> {
  let summarized = 0
  let conversation = 0

  const content = await readSessionFile(sessionPath)
  if (content === null) return { summarized, conversation, sessionPath }

  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: unknown
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>

    const isSummary =
      e['type'] === 'summary' ||
      e['isSummary'] === true ||
      (e['message'] as Record<string, unknown> | undefined)?.['role'] === 'summary'

    if (isSummary) {
      const usageObj = e['usage'] as Record<string, unknown> | undefined
      const t = usageObj?.['input_tokens']
      if (typeof t === 'number') {
        summarized += t
      } else {
        try { warn(`context-usage: summary entry missing usage.input_tokens in ${sessionPath ?? 'unknown'}`) } catch {}
      }
    } else {
      const msgObj = e['message'] as Record<string, unknown> | undefined
      const msgUsage = msgObj?.['usage'] as Record<string, unknown> | undefined
      const t = msgUsage?.['input_tokens']
      if (typeof t === 'number') conversation += t
    }
  }

  return { summarized, conversation, sessionPath }
}

// ---------------------------------------------------------------------------
// View builders
// ---------------------------------------------------------------------------

async function buildClaudeView(opts: {
  projectPath?: string
  sessionPath?: string
  modelContext: number
}): Promise<ContextUsageView> {
  const effectiveSessionPath =
    opts.sessionPath ?? (await findLatestClaudeSession()) ?? undefined

  const [session, rules, skills, mcp, subagents] = await Promise.all([
    effectiveSessionPath ? parseClaudeSession(effectiveSessionPath) : Promise.resolve({ summarized: 0, conversation: 0, sessionPath: undefined }),
    buildRulesSegment(opts.projectPath),
    buildSkillsSegment(opts.projectPath),
    buildMcpSegment(opts.projectPath),
    buildSubagentsSegment(opts.projectPath),
  ])

  const segments: ContextSegment[] = [
    buildSystemPromptSegment(),
    buildToolsSegment(),
    rules,
    skills,
    mcp,
    subagents,
    {
      category: 'summarizedConversation',
      tokens: session.summarized,
      estimated: true,
    },
    {
      category: 'conversation',
      tokens: session.conversation,
      estimated: true,
    },
  ]

  const total = segments.reduce((sum, s) => sum + s.tokens, 0)
  return {
    source: 'claude',
    sessionPath: effectiveSessionPath,
    segments,
    total,
    modelContext: opts.modelContext,
    percentFull: opts.modelContext > 0 ? total / opts.modelContext : 0,
  }
}

async function buildAgentLoopView(opts: {
  projectPath?: string
  modelContext: number
}): Promise<ContextUsageView> {
  const NOTE = 'agent-loop ledger has no per-turn categorization'

  const [rules, skills, mcp, subagents] = await Promise.all([
    buildRulesSegment(opts.projectPath),
    buildSkillsSegment(opts.projectPath),
    buildMcpSegment(opts.projectPath),
    buildSubagentsSegment(opts.projectPath),
  ])

  const segments: ContextSegment[] = [
    buildSystemPromptSegment(),
    buildToolsSegment(),
    rules,
    skills,
    mcp,
    subagents,
    { category: 'summarizedConversation', tokens: 0, estimated: true, note: NOTE },
    { category: 'conversation', tokens: 0, estimated: true, note: NOTE },
  ]

  const total = segments.reduce((sum, s) => sum + s.tokens, 0)
  return {
    source: 'agent-loop',
    segments,
    total,
    modelContext: opts.modelContext,
    percentFull: opts.modelContext > 0 ? total / opts.modelContext : 0,
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function computeContextUsage(opts: {
  projectPath?: string
  source?: ContextSource
  sessionPath?: string
  modelContext?: number
}): Promise<ContextUsage> {
  const source = opts.source ?? 'all'
  const modelContext = opts.modelContext ?? TOKEN_CONSTANTS.defaultModelContext

  const views: ContextUsageView[] = []

  if (source === 'claude' || source === 'all') {
    views.push(await buildClaudeView({ projectPath: opts.projectPath, sessionPath: opts.sessionPath, modelContext }))
  }

  if (source === 'agent-loop' || source === 'all') {
    views.push(await buildAgentLoopView({ projectPath: opts.projectPath, modelContext }))
  }

  return {
    views,
    computedAt: new Date().toISOString(),
    projectPath: opts.projectPath,
  }
}
