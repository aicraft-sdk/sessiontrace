import { estimatedOf } from './estimates.js'
import { readdir, stat } from 'fs/promises'
import { basename, join } from 'path'
import { readSessionLines } from '../fs-utils.js'
import { stripAnsi } from '../format.js'
import { calculateCost, getShortModelName } from '../models.js'
import type {
  AssistantMessageContent,
  ClassifiedTurn,
  ContentBlock,
  DateRange,
  JournalEntry,
  ParsedApiCall,
  ParsedTurn,
  ProjectSummary,
  SessionSummary,
  TokenUsage,
  ToolUseBlock,
} from '../types.js'
import { classifyTurn, BASH_TOOLS } from '../classifier.js'
import { extractBashCommands } from '../bash-utils.js'
import { mergePrWork, prWorkIn, type PrWork } from '../pr-signals.js'

function unsanitizePath(dirName: string): string {
  return dirName.replace(/-/g, '/')
}

function parseJsonlLine(line: string): JournalEntry | null {
  try {
    return JSON.parse(line) as JournalEntry
  } catch {
    return null
  }
}

function extractToolNames(content: ContentBlock[]): string[] {
  return content
    .filter((b): b is ToolUseBlock => b.type === 'tool_use')
    .map(b => b.name)
}

export function extractMcpTools(tools: string[]): string[] {
  return tools.filter(t => t.startsWith('mcp__'))
}

export function extractCoreTools(tools: string[]): string[] {
  return tools.filter(t => !t.startsWith('mcp__'))
}

function extractBashCommandsFromContent(content: ContentBlock[]): string[] {
  return content
    .filter((b): b is ToolUseBlock => b.type === 'tool_use' && BASH_TOOLS.has((b as ToolUseBlock).name))
    .flatMap(b => {
      const command = (b.input as Record<string, unknown>)?.command
      return typeof command === 'string' ? extractBashCommands(command).map(stripAnsi) : []
    })
}

function extractPrWork(content: ContentBlock[]): PrWork | undefined {
  let work: PrWork | undefined
  for (const b of content) {
    if (b.type !== 'tool_use' || !BASH_TOOLS.has((b as ToolUseBlock).name)) continue
    const command = ((b as ToolUseBlock).input as Record<string, unknown>)?.command
    if (typeof command === 'string') work = mergePrWork(work, prWorkIn(command))
  }
  return work
}

function getUserMessageText(entry: JournalEntry): string {
  if (!entry.message || entry.message.role !== 'user') return ''
  const content = entry.message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text)
      .join(' ')
  }
  return ''
}

function getMessageId(entry: JournalEntry): string | null {
  if (entry.type !== 'assistant') return null
  const msg = entry.message as AssistantMessageContent | undefined
  return msg?.id ?? null
}

// Claude Code writes the text of a failed request ("API Error: 529 …") as an assistant message with this model and
// isApiErrorMessage: true. No request was billed, so it is not a model call.
const SYNTHETIC_MODEL = '<synthetic>'

export function parseApiCall(entry: JournalEntry): ParsedApiCall | null {
  if (entry.type !== 'assistant') return null
  if ((entry as { isApiErrorMessage?: unknown }).isApiErrorMessage === true) return null
  const msg = entry.message as AssistantMessageContent | undefined
  if (!msg?.usage || !msg?.model || msg.model === SYNTHETIC_MODEL) return null

  const usage = msg.usage
  const tokens: TokenUsage = {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    webSearchRequests: usage.server_tool_use?.web_search_requests ?? 0,
  }

  const tools = extractToolNames(msg.content ?? [])
  const cacheWrite1hTokens = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  const costUSD = calculateCost(
    msg.model,
    tokens.inputTokens,
    tokens.outputTokens,
    tokens.cacheCreationInputTokens,
    tokens.cacheReadInputTokens,
    tokens.webSearchRequests,
    usage.speed ?? 'standard',
    cacheWrite1hTokens,
  )

  const bashCmds = extractBashCommandsFromContent(msg.content ?? [])
  const prWork = extractPrWork(msg.content ?? [])

  return {
    provider: 'claude',
    model: msg.model,
    usage: tokens,
    costUSD,
    tools,
    mcpTools: extractMcpTools(tools),
    hasAgentSpawn: tools.includes('Agent'),
    hasPlanMode: tools.includes('EnterPlanMode'),
    speed: usage.speed ?? 'standard',
    timestamp: entry.timestamp ?? '',
    bashCommands: bashCmds,
    deduplicationKey: msg.id ?? `claude:${entry.timestamp}`,
    cacheWrite1hTokens,
    ...(prWork ? { prWork } : {}),
    ...(typeof entry.gitBranch === 'string' && entry.gitBranch ? { gitBranch: entry.gitBranch } : {}),
  }
}

// Claude Code writes one API response as several lines that share the message id, one per content block (thinking,
// text, each tool_use), each repeating the usage. Keep one call per message, but with every line's tools and the
// largest usage seen (a line written mid-stream can carry a lower output count than the final one).
function mergeStreamedCall(into: ParsedApiCall, next: ParsedApiCall): void {
  into.tools.push(...next.tools)
  into.mcpTools.push(...next.mcpTools)
  into.bashCommands.push(...next.bashCommands)
  into.prWork = mergePrWork(into.prWork, next.prWork)
  if (!into.prWork) delete into.prWork
  into.hasAgentSpawn ||= next.hasAgentSpawn
  into.hasPlanMode ||= next.hasPlanMode
  const u = into.usage
  const n = next.usage
  const before = [u.inputTokens, u.outputTokens, u.cacheCreationInputTokens, u.cacheReadInputTokens, u.webSearchRequests, into.cacheWrite1hTokens ?? 0]
  u.inputTokens = Math.max(u.inputTokens, n.inputTokens)
  u.outputTokens = Math.max(u.outputTokens, n.outputTokens)
  u.cacheCreationInputTokens = Math.max(u.cacheCreationInputTokens, n.cacheCreationInputTokens)
  u.cacheReadInputTokens = Math.max(u.cacheReadInputTokens, n.cacheReadInputTokens)
  u.webSearchRequests = Math.max(u.webSearchRequests, n.webSearchRequests)
  into.cacheWrite1hTokens = Math.max(into.cacheWrite1hTokens ?? 0, next.cacheWrite1hTokens ?? 0)
  const after = [u.inputTokens, u.outputTokens, u.cacheCreationInputTokens, u.cacheReadInputTokens, u.webSearchRequests, into.cacheWrite1hTokens]
  if (after.some((v, i) => v !== before[i])) {
    into.costUSD = calculateCost(into.model, u.inputTokens, u.outputTokens, u.cacheCreationInputTokens, u.cacheReadInputTokens, u.webSearchRequests, into.speed, into.cacheWrite1hTokens)
  }
}

export function groupIntoTurns(entries: JournalEntry[], seenMsgIds: Set<string>): ParsedTurn[] {
  const turns: ParsedTurn[] = []
  let currentUserMessage = ''
  let currentCalls: ParsedApiCall[] = []
  let currentTimestamp = ''
  let currentSessionId = ''
  // Calls of this file by message id: a later line of the same message is merged in, not dropped. seenMsgIds still
  // drops a message already counted from another file (a resumed session copies earlier messages).
  const callsById = new Map<string, ParsedApiCall>()

  for (const entry of entries) {
    if (entry.type === 'user') {
      const text = getUserMessageText(entry)
      if (text.trim()) {
        if (currentCalls.length > 0) {
          turns.push({
            userMessage: currentUserMessage,
            assistantCalls: currentCalls,
            timestamp: currentTimestamp,
            sessionId: currentSessionId,
          })
        }
        currentUserMessage = text
        currentCalls = []
        currentTimestamp = entry.timestamp ?? ''
        currentSessionId = entry.sessionId ?? ''
      }
    } else if (entry.type === 'assistant') {
      const msgId = getMessageId(entry)
      const earlier = msgId ? callsById.get(msgId) : undefined
      if (earlier) {
        const next = parseApiCall(entry)
        if (next) mergeStreamedCall(earlier, next)
        continue
      }
      if (msgId && seenMsgIds.has(msgId)) continue
      const call = parseApiCall(entry)
      if (!call) continue
      if (msgId) {
        seenMsgIds.add(msgId)
        callsById.set(msgId, call)
      }
      currentCalls.push(call)
    }
  }

  if (currentCalls.length > 0) {
    turns.push({
      userMessage: currentUserMessage,
      assistantCalls: currentCalls,
      timestamp: currentTimestamp,
      sessionId: currentSessionId,
    })
  }

  return turns
}

export function buildSessionSummary(
  sessionId: string,
  project: string,
  turns: ClassifiedTurn[],
): SessionSummary {
  const modelBreakdown: SessionSummary['modelBreakdown'] = Object.create(null)
  const toolBreakdown: SessionSummary['toolBreakdown'] = Object.create(null)
  const mcpBreakdown: SessionSummary['mcpBreakdown'] = Object.create(null)
  const bashBreakdown: SessionSummary['bashBreakdown'] = Object.create(null)
  const categoryBreakdown: SessionSummary['categoryBreakdown'] = Object.create(null)

  let totalCost = 0
  let totalInput = 0
  let totalOutput = 0
  let totalCacheRead = 0
  let totalCacheWrite = 0
  let apiCalls = 0
  let estimatedCost = 0
  let firstTs = ''
  let lastTs = ''

  for (const turn of turns) {
    const turnCost = turn.assistantCalls.reduce((s, c) => s + c.costUSD, 0)

    if (!categoryBreakdown[turn.category]) {
      categoryBreakdown[turn.category] = { turns: 0, costUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 }
    }
    categoryBreakdown[turn.category].turns++
    categoryBreakdown[turn.category].costUSD += turnCost
    if (turn.hasEdits) {
      categoryBreakdown[turn.category].editTurns++
      categoryBreakdown[turn.category].retries += turn.retries
      if (turn.retries === 0) categoryBreakdown[turn.category].oneShotTurns++
    }

    for (const call of turn.assistantCalls) {
      totalCost += call.costUSD
      if (call.costIsEstimated) estimatedCost += call.costUSD
      totalInput += call.usage.inputTokens
      totalOutput += call.usage.outputTokens
      totalCacheRead += call.usage.cacheReadInputTokens
      totalCacheWrite += call.usage.cacheCreationInputTokens
      apiCalls++

      const modelKey = getShortModelName(call.model)
      if (!modelBreakdown[modelKey]) {
        modelBreakdown[modelKey] = {
          calls: 0,
          costUSD: 0,
          tokens: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
        }
      }
      modelBreakdown[modelKey].calls++
      modelBreakdown[modelKey].costUSD += call.costUSD
      if (call.costIsEstimated) modelBreakdown[modelKey].estimatedCostUSD = (modelBreakdown[modelKey].estimatedCostUSD ?? 0) + call.costUSD
      modelBreakdown[modelKey].tokens.inputTokens += call.usage.inputTokens
      modelBreakdown[modelKey].tokens.outputTokens += call.usage.outputTokens
      modelBreakdown[modelKey].tokens.cacheReadInputTokens += call.usage.cacheReadInputTokens
      modelBreakdown[modelKey].tokens.cacheCreationInputTokens += call.usage.cacheCreationInputTokens

      for (const tool of extractCoreTools(call.tools)) {
        toolBreakdown[tool] = toolBreakdown[tool] ?? { calls: 0 }
        toolBreakdown[tool].calls++
      }
      for (const mcp of call.mcpTools) {
        const server = mcp.split('__')[1] ?? mcp
        mcpBreakdown[server] = mcpBreakdown[server] ?? { calls: 0 }
        mcpBreakdown[server].calls++
      }
      for (const cmd of call.bashCommands) {
        bashBreakdown[cmd] = bashBreakdown[cmd] ?? { calls: 0 }
        bashBreakdown[cmd].calls++
      }

      if (!firstTs || call.timestamp < firstTs) firstTs = call.timestamp
      if (!lastTs || call.timestamp > lastTs) lastTs = call.timestamp
    }
  }

  return {
    sessionId,
    project,
    firstTimestamp: firstTs || turns[0]?.timestamp || '',
    lastTimestamp: lastTs || turns[turns.length - 1]?.timestamp || '',
    totalCostUSD: totalCost,
    ...(estimatedCost > 0 ? { estimatedCostUSD: estimatedCost } : {}),
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    totalCacheReadTokens: totalCacheRead,
    totalCacheWriteTokens: totalCacheWrite,
    apiCalls,
    turns,
    modelBreakdown,
    toolBreakdown,
    mcpBreakdown,
    bashBreakdown,
    categoryBreakdown,
  }
}

// Turns of one transcript file, in the date range when one is given; null when the file holds none.
async function parseFileTurns(
  filePath: string,
  seenMsgIds: Set<string>,
  dateRange?: DateRange,
): Promise<ParsedTurn[] | null> {
  // Skip files whose mtime is older than the range start. A session file
  // can only contain entries up to its last-modified time; if that predates
  // the requested range, nothing in this file can match.
  if (dateRange) {
    try {
      const s = await stat(filePath)
      if (s.mtimeMs < dateRange.start.getTime()) return null
    } catch { /* fall through to normal read; missing stat shouldn't break parsing */ }
  }
  const entries: JournalEntry[] = []
  let hasLines = false

  for await (const line of readSessionLines(filePath)) {
    hasLines = true
    const entry = parseJsonlLine(line)
    if (entry) entries.push(entry)
  }

  if (!hasLines) return null

  if (entries.length === 0) return null

  let turns = groupIntoTurns(entries, seenMsgIds)
  if (dateRange) {
    // Bucket a turn by the timestamp of its first assistant call (when the cost was
    // actually incurred). Filtering entries directly produced orphan assistant calls
    // when a user message sat in one day and the response landed in another -- those
    // got pushed as turns with empty timestamps, which some code paths counted and
    // others dropped, producing inconsistent Today totals.
    turns = turns.filter(turn => {
      if (turn.assistantCalls.length === 0) return false
      const firstCallTs = turn.assistantCalls[0]!.timestamp
      if (!firstCallTs) return false
      const ts = new Date(firstCallTs)
      return ts >= dateRange.start && ts <= dateRange.end
    })
    if (turns.length === 0) return null
  }
  return turns
}

export async function parseSessionFile(
  filePath: string,
  project: string,
  seenMsgIds: Set<string>,
  dateRange?: DateRange,
): Promise<SessionSummary | null> {
  return parseSessionFiles(basename(filePath, '.jsonl'), [filePath], project, seenMsgIds, dateRange)
}

/**
 * One session from its transcript and its subagents' transcripts: a subagent's calls are part of the session that
 * spawned it (its cost, tools and turns), not a session of their own.
 */
export async function parseSessionFiles(
  sessionId: string,
  filePaths: string[],
  project: string,
  seenMsgIds: Set<string>,
  dateRange?: DateRange,
): Promise<SessionSummary | null> {
  const turns: ParsedTurn[] = []
  for (const filePath of filePaths) {
    const fileTurns = await parseFileTurns(filePath, seenMsgIds, dateRange)
    if (fileTurns) turns.push(...fileTurns)
  }
  if (turns.length === 0) return null
  if (filePaths.length > 1) {
    const at = (t: ParsedTurn): string => t.assistantCalls[0]?.timestamp || t.timestamp
    turns.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0))
  }
  return buildSessionSummary(sessionId, project, turns.map(classifyTurn))
}

type SessionFiles = { sessionId: string; files: string[] }

// `<id>.jsonl` plus the subagent transcripts Claude Code keeps in `<id>/subagents/`, grouped per session. A subagent
// directory whose main transcript is gone still forms a session of its own, under the same id.
async function collectSessionFiles(dirPath: string): Promise<SessionFiles[]> {
  const names = await readdir(dirPath).catch(() => [] as string[])
  const sessions = new Map<string, string[]>()
  for (const name of names) {
    if (name.endsWith('.jsonl')) sessions.set(basename(name, '.jsonl'), [join(dirPath, name)])
  }
  for (const name of names) {
    if (name.endsWith('.jsonl')) continue
    const subagentsPath = join(dirPath, name, 'subagents')
    const subFiles = await readdir(subagentsPath).catch(() => [] as string[])
    const jsonl = subFiles.filter((sf) => sf.endsWith('.jsonl')).map((sf) => join(subagentsPath, sf))
    if (jsonl.length === 0) continue
    const files = sessions.get(name) ?? []
    files.push(...jsonl)
    sessions.set(name, files)
  }
  return [...sessions].map(([sessionId, files]) => ({ sessionId, files }))
}

export async function scanProjectDirs(dirs: Array<{ path: string; name: string }>, seenMsgIds: Set<string>, dateRange?: DateRange): Promise<ProjectSummary[]> {
  const projectMap = new Map<string, SessionSummary[]>()

  for (const { path: dirPath, name: dirName } of dirs) {
    for (const { sessionId, files } of await collectSessionFiles(dirPath)) {
      const session = await parseSessionFiles(sessionId, files, dirName, seenMsgIds, dateRange)
      if (session && session.apiCalls > 0) {
        const existing = projectMap.get(dirName) ?? []
        existing.push(session)
        projectMap.set(dirName, existing)
      }
    }
  }

  const projects: ProjectSummary[] = []
  for (const [dirName, sessions] of projectMap) {
    projects.push({
      project: dirName,
      projectPath: unsanitizePath(dirName),
      sessions,
      totalCostUSD: sessions.reduce((s, sess) => s + sess.totalCostUSD, 0),
      ...estimatedOf(sessions),
      totalApiCalls: sessions.reduce((s, sess) => s + sess.apiCalls, 0),
    })
  }

  return projects
}

export { unsanitizePath }
