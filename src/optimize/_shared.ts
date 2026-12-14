import { readdir, stat } from 'fs/promises'
import { existsSync, statSync, lstatSync } from 'fs'
import { basename, join } from 'path'
import { homedir } from 'os'
import { readSessionLines, readSessionFileSync } from '../fs-utils.js'
import type { DateRange } from '../types.js'

// ============================================================================
// Display constants
// ============================================================================

export const ORANGE = '#FF8C42'
export const DIM = '#666666'
export const GOLD = '#FFD700'
export const CYAN = '#5BF5E0'
export const GREEN = '#5BF5A0'
export const RED = '#F55B5B'

// ============================================================================
// Token estimation constants
// ============================================================================

export const AVG_TOKENS_PER_READ = 600
export const TOKENS_PER_MCP_TOOL = 400
export const TOOLS_PER_MCP_SERVER = 5
export const TOKENS_PER_AGENT_DEF = 80
export const TOKENS_PER_SKILL_DEF = 80
export const TOKENS_PER_COMMAND_DEF = 60
export const CLAUDEMD_TOKENS_PER_LINE = 13
// Claude Code doesn't expose the bundled-skill/workflow catalogue as
// enumerable files the way custom skills are (~/.claude/skills/*), so unlike
// TOKENS_PER_SKILL_DEF x count this is a single flat order-of-magnitude
// estimate for the whole catalogue's footprint, not a measured per-skill
// value. Disclosed, not precise.
export const BUNDLED_SKILLS_TOKENS_ESTIMATE = 3000
export const BASH_TOKENS_PER_CHAR = 0.25

// ============================================================================
// Detector thresholds
// ============================================================================

export const CLAUDEMD_HEALTHY_LINES = 200
export const CLAUDEMD_HIGH_THRESHOLD_LINES = 400
export const MIN_JUNK_READS_TO_FLAG = 3
export const JUNK_READS_HIGH_THRESHOLD = 20
export const JUNK_READS_MEDIUM_THRESHOLD = 5
export const MIN_DUPLICATE_READS_TO_FLAG = 5
export const DUPLICATE_READS_HIGH_THRESHOLD = 30
export const DUPLICATE_READS_MEDIUM_THRESHOLD = 10
export const MIN_EDITS_FOR_RATIO = 10
export const HEALTHY_READ_EDIT_RATIO = 4
export const LOW_RATIO_HIGH_THRESHOLD = 2
export const LOW_RATIO_MEDIUM_THRESHOLD = 3
export const MIN_API_CALLS_FOR_CACHE = 10
export const CACHE_EXCESS_HIGH_THRESHOLD = 15000
export const UNUSED_MCP_HIGH_THRESHOLD = 3
export const GHOST_AGENTS_HIGH_THRESHOLD = 5
export const GHOST_AGENTS_MEDIUM_THRESHOLD = 2
export const GHOST_SKILLS_HIGH_THRESHOLD = 10
export const GHOST_SKILLS_MEDIUM_THRESHOLD = 5
export const GHOST_COMMANDS_MEDIUM_THRESHOLD = 10
export const MCP_NEW_CONFIG_GRACE_MS = 24 * 60 * 60 * 1000
export const BASH_DEFAULT_LIMIT = 30000
export const BASH_RECOMMENDED_LIMIT = 15000

// ============================================================================
// File system constants
// ============================================================================

export const MAX_IMPORT_DEPTH = 5
export const IMPORT_PATTERN = /^@(\.\.?\/[^\s]+|\/[^\s]+)/gm
export const COMMAND_PATTERN = /<command-name>([^<]+)<\/command-name>|(?:^|\s)\/([a-zA-Z][\w-]*)/gm

export const JUNK_DIRS = [
  'node_modules', '.git', 'dist', 'build', '__pycache__', '.next',
  '.nuxt', '.output', 'coverage', '.cache', '.tsbuildinfo',
  '.venv', 'venv', '.svn', '.hg',
]
export const JUNK_PATTERN = new RegExp(`/(?:${JUNK_DIRS.join('|')})/`)

export const SHELL_PROFILES = ['.zshrc', '.bashrc', '.bash_profile', '.profile']

export const TOP_ITEMS_PREVIEW = 3
export const GHOST_NAMES_PREVIEW = 5
export const GHOST_CLEANUP_COMMANDS_LIMIT = 10

// ============================================================================
// Time-window constants
// ============================================================================

export const RECENT_WINDOW_HOURS = 48
export const RECENT_WINDOW_MS = RECENT_WINDOW_HOURS * 60 * 60 * 1000
export const DEFAULT_TREND_PERIOD_DAYS = 30
export const DEFAULT_TREND_PERIOD_MS = DEFAULT_TREND_PERIOD_DAYS * 24 * 60 * 60 * 1000
export const IMPROVING_THRESHOLD = 0.5

// ============================================================================
// Public types
// ============================================================================

export type Impact = 'high' | 'medium' | 'low'
export type HealthGrade = 'A' | 'B' | 'C' | 'D' | 'F'

export type WasteAction =
  | { type: 'paste'; label: string; text: string }
  | { type: 'command'; label: string; text: string }
  | { type: 'file-content'; label: string; path: string; content: string }
  | { type: 'settings-json'; label: string; patch: Record<string, unknown>; savingsTokens: number }

export type Trend = 'active' | 'improving'

export type WasteFinding = {
  title: string
  explanation: string
  impact: Impact
  tokensSaved: number
  fix: WasteAction
  // A settings.json-based remediation offered alongside `fix` (e.g. a file-archive
  // fix paired with a non-destructive skillOverrides/permissions.deny alternative).
  alternativeFix?: WasteAction
  trend?: Trend
}

export type OptimizeResult = {
  findings: WasteFinding[]
  costRate: number
  healthScore: number
  healthGrade: HealthGrade
}

export type ToolCall = {
  name: string
  input: Record<string, unknown>
  sessionId: string
  project: string
  recent?: boolean
}

export type ApiCallMeta = {
  cacheCreationTokens: number
  version: string
  recent?: boolean
}

export type ScanData = {
  toolCalls: ToolCall[]
  projectCwds: Set<string>
  apiCalls: ApiCallMeta[]
  userMessages: string[]
}

export type ScanFileResult = {
  calls: ToolCall[]
  cwds: string[]
  apiCalls: ApiCallMeta[]
  userMessages: string[]
}

// ============================================================================
// Shared helpers (used by detectors and scanner)
// ============================================================================

export function inRange(timestamp: string | undefined, range: DateRange | undefined): boolean {
  if (!range) return true
  if (!timestamp) return false
  const ts = new Date(timestamp)
  return ts >= range.start && ts <= range.end
}

export function isRecent(timestamp: string | undefined, cutoff: number): boolean {
  if (!timestamp) return false
  return new Date(timestamp).getTime() >= cutoff
}

export async function collectJsonlFiles(dirPath: string): Promise<string[]> {
  const files = await readdir(dirPath).catch(() => [])
  const result = files.filter(f => f.endsWith('.jsonl')).map(f => join(dirPath, f))
  for (const entry of files) {
    if (entry.endsWith('.jsonl')) continue
    const subPath = join(dirPath, entry, 'subagents')
    const subFiles = await readdir(subPath).catch(() => [])
    for (const sf of subFiles) {
      if (sf.endsWith('.jsonl')) result.push(join(subPath, sf))
    }
  }
  return result
}

export async function isFileStaleForRange(filePath: string, range: DateRange | undefined): Promise<boolean> {
  if (!range) return false
  try {
    const s = await stat(filePath)
    return s.mtimeMs < range.start.getTime()
  } catch { return false }
}

export async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let idx = 0
  async function next(): Promise<void> {
    while (idx < items.length) {
      const current = idx++
      await worker(items[current])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => next()))
}

export async function scanJsonlFile(
  filePath: string,
  project: string,
  dateRange: DateRange | undefined,
  recentCutoffMs = Date.now() - RECENT_WINDOW_MS,
): Promise<ScanFileResult> {
  const calls: ToolCall[] = []
  const cwds: string[] = []
  const apiCalls: ApiCallMeta[] = []
  const userMessages: string[] = []
  const sessionId = basename(filePath, '.jsonl')
  let lastVersion = ''

  for await (const line of readSessionLines(filePath)) {
    if (!line.trim()) continue
    let entry: Record<string, unknown>
    try { entry = JSON.parse(line) } catch { continue }

    if (entry.version && typeof entry.version === 'string') lastVersion = entry.version

    const ts = typeof entry.timestamp === 'string' ? entry.timestamp : undefined
    const withinRange = inRange(ts, dateRange)
    const recent = isRecent(ts, recentCutoffMs)

    if (entry.cwd && typeof entry.cwd === 'string' && withinRange) cwds.push(entry.cwd)

    if (entry.type === 'user') {
      if (!withinRange) continue
      const msg = entry.message as Record<string, unknown> | undefined
      const msgContent = msg?.content
      if (typeof msgContent === 'string') {
        userMessages.push(msgContent)
      } else if (Array.isArray(msgContent)) {
        for (const block of msgContent) {
          if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
            userMessages.push(block.text)
          }
        }
      }
      continue
    }

    if (entry.type !== 'assistant') continue
    if (!withinRange) continue

    const msg = entry.message as Record<string, unknown> | undefined
    const usage = msg?.usage as Record<string, unknown> | undefined
    if (usage) {
      const cacheCreate = (usage.cache_creation_input_tokens as number) ?? 0
      if (cacheCreate > 0) apiCalls.push({ cacheCreationTokens: cacheCreate, version: lastVersion, recent })
    }

    const blocks = msg?.content
    if (!Array.isArray(blocks)) continue

    for (const block of blocks) {
      if (block.type !== 'tool_use') continue
      calls.push({
        name: block.name as string,
        input: (block.input as Record<string, unknown>) ?? {},
        sessionId,
        project,
        recent,
      })
    }
  }

  return { calls, cwds, apiCalls, userMessages }
}

// ============================================================================
// Shared cross-detector helpers
// ============================================================================

export function readJsonFile(path: string): Record<string, unknown> | null {
  const raw = readSessionFileSync(path)
  if (raw === null) return null
  try { return JSON.parse(raw) } catch { return null }
}

export function shortHomePath(absPath: string): string {
  const home = homedir()
  return absPath.startsWith(home) ? '~' + absPath.slice(home.length) : absPath
}

export function isReadTool(name: string): boolean {
  return name === 'Read' || name === 'FileReadTool'
}

export type McpConfigEntry = { normalized: string; original: string; mtime: number }

export function loadMcpConfigs(projectCwds: Iterable<string>): Map<string, McpConfigEntry> {
  const servers = new Map<string, McpConfigEntry>()
  const configPaths = [
    join(homedir(), '.claude', 'settings.json'),
    join(homedir(), '.claude', 'settings.local.json'),
  ]
  for (const cwd of projectCwds) {
    configPaths.push(join(cwd, '.mcp.json'))
    configPaths.push(join(cwd, '.claude', 'settings.json'))
    configPaths.push(join(cwd, '.claude', 'settings.local.json'))
  }

  for (const p of configPaths) {
    if (!existsSync(p)) continue
    const config = readJsonFile(p)
    if (!config) continue
    let mtime = 0
    try { mtime = statSync(p).mtimeMs } catch {}
    const serversObj = (config.mcpServers ?? {}) as Record<string, unknown>
    for (const name of Object.keys(serversObj)) {
      const normalized = name.replace(/:/g, '_')
      const existing = servers.get(normalized)
      if (!existing || existing.mtime < mtime) {
        servers.set(normalized, { normalized, original: name, mtime })
      }
    }
  }
  return servers
}

export function expandImports(filePath: string, seen: Set<string>, depth: number): { totalLines: number; importedFiles: number } {
  if (depth > MAX_IMPORT_DEPTH || seen.has(filePath)) return { totalLines: 0, importedFiles: 0 }
  seen.add(filePath)
  const content = readSessionFileSync(filePath)
  if (content === null) return { totalLines: 0, importedFiles: 0 }

  let totalLines = content.split('\n').length
  let importedFiles = 0
  const dir = join(filePath, '..')

  IMPORT_PATTERN.lastIndex = 0
  for (const match of content.matchAll(IMPORT_PATTERN)) {
    const rawPath = match[1]
    if (!rawPath) continue
    const resolved = rawPath.startsWith('/') ? rawPath : join(dir, rawPath)
    if (!existsSync(resolved)) continue
    const nested = expandImports(resolved, seen, depth + 1)
    totalLines += nested.totalLines
    importedFiles += 1 + nested.importedFiles
  }

  return { totalLines, importedFiles }
}

export async function listMarkdownFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  try {
    const entries = await readdir(dir)
    return entries.filter(e => e.endsWith('.md')).map(e => e.replace(/\.md$/, ''))
  } catch { return [] }
}

export async function listSkillDirs(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  try {
    const entries = await readdir(dir)
    const names: string[] = []
    for (const entry of entries) {
      if (existsSync(join(dir, entry, 'SKILL.md'))) names.push(entry)
    }
    return names
  } catch { return [] }
}

// Like listSkillDirs, but excludes entries that are themselves symlinks. Marketplace/
// vendoring tooling commonly materializes Anthropic's own bundled/first-party skills
// (e.g. "harden", "optimize") as symlinks directly inside ~/.claude/skills/ — those are
// NOT genuinely custom skills even though they pass the SKILL.md existence check. Callers
// that need to distinguish "truly user-authored custom skill" from "anything discoverable
// under ~/.claude/skills/" (e.g. detectUnusedBundledSkills's bundled-vs-custom classifier)
// must use this instead of listSkillDirs.
export async function listCustomSkillDirs(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  try {
    const entries = await readdir(dir)
    const names: string[] = []
    for (const entry of entries) {
      const entryPath = join(dir, entry)
      let entryStat
      try { entryStat = lstatSync(entryPath) } catch { continue }
      if (entryStat.isSymbolicLink()) continue // symlinked entry — not genuinely custom
      if (existsSync(join(entryPath, 'SKILL.md'))) names.push(entry)
    }
    return names
  } catch { return [] }
}

export function readShellProfileLimit(): number | null {
  for (const profile of SHELL_PROFILES) {
    const path = join(homedir(), profile)
    if (!existsSync(path)) continue
    const content = readSessionFileSync(path)
    if (content === null) continue
    const match = content.match(/^\s*export\s+BASH_MAX_OUTPUT_LENGTH\s*=\s*['"]?(\d+)['"]?/m)
    if (match) return parseInt(match[1], 10)
  }
  return null
}

// ============================================================================
// Trend helpers
// ============================================================================

type TrendInputs = {
  recentCount: number
  recentWindowMs: number
  baselineCount: number
  baselineWindowMs: number
  hasRecentActivity: boolean
}

export function computeTrend(inputs: TrendInputs): Trend | 'resolved' {
  const { recentCount, recentWindowMs, baselineCount, baselineWindowMs, hasRecentActivity } = inputs
  if (baselineCount === 0) return 'active'
  if (recentCount === 0 && hasRecentActivity) return 'resolved'
  if (!hasRecentActivity) return 'active'
  const baselineRate = baselineCount / baselineWindowMs
  const recentRate = recentCount / Math.max(recentWindowMs, 1)
  if (recentRate < baselineRate * IMPROVING_THRESHOLD) return 'improving'
  return 'active'
}

export function sessionTrend(
  recentItemCount: number,
  totalItemCount: number,
  dateRange: DateRange | undefined,
  hasRecentActivity: boolean,
): Trend | 'resolved' {
  const now = Date.now()
  const baselineCount = totalItemCount - recentItemCount
  const periodStart = dateRange ? dateRange.start.getTime() : now - DEFAULT_TREND_PERIOD_MS
  const recentStart = now - RECENT_WINDOW_MS
  const baselineWindowMs = Math.max(recentStart - periodStart, 1)
  return computeTrend({
    recentCount: recentItemCount,
    recentWindowMs: RECENT_WINDOW_MS,
    baselineCount,
    baselineWindowMs,
    hasRecentActivity,
  })
}
