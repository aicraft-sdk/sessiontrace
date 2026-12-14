import { existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import type { DateRange, ProjectSummary } from '../types.js'
import { formatTokens } from '../format.js'
import {
  AVG_TOKENS_PER_READ,
  BASH_DEFAULT_LIMIT,
  BASH_RECOMMENDED_LIMIT,
  BASH_TOKENS_PER_CHAR,
  BUNDLED_SKILLS_TOKENS_ESTIMATE,
  CACHE_EXCESS_HIGH_THRESHOLD,
  CLAUDEMD_HEALTHY_LINES,
  CLAUDEMD_HIGH_THRESHOLD_LINES,
  CLAUDEMD_TOKENS_PER_LINE,
  GHOST_AGENTS_HIGH_THRESHOLD,
  GHOST_AGENTS_MEDIUM_THRESHOLD,
  GHOST_CLEANUP_COMMANDS_LIMIT,
  GHOST_COMMANDS_MEDIUM_THRESHOLD,
  GHOST_NAMES_PREVIEW,
  GHOST_SKILLS_HIGH_THRESHOLD,
  GHOST_SKILLS_MEDIUM_THRESHOLD,
  HEALTHY_READ_EDIT_RATIO,
  IMPROVING_THRESHOLD,
  LOW_RATIO_HIGH_THRESHOLD,
  LOW_RATIO_MEDIUM_THRESHOLD,
  MCP_NEW_CONFIG_GRACE_MS,
  MIN_API_CALLS_FOR_CACHE,
  MIN_EDITS_FOR_RATIO,
  TOKENS_PER_AGENT_DEF,
  TOKENS_PER_COMMAND_DEF,
  TOKENS_PER_MCP_TOOL,
  TOKENS_PER_SKILL_DEF,
  TOOLS_PER_MCP_SERVER,
  TOP_ITEMS_PREVIEW,
  UNUSED_MCP_HIGH_THRESHOLD,
  COMMAND_PATTERN,
  expandImports,
  listCustomSkillDirs,
  listMarkdownFiles,
  listSkillDirs,
  loadMcpConfigs,
  readShellProfileLimit,
  sessionTrend,
  shortHomePath,
  type ApiCallMeta,
  type Impact,
  type ToolCall,
  type Trend,
  type WasteFinding,
} from './_shared.js'

export function detectUnusedMcp(
  calls: ToolCall[],
  projects: ProjectSummary[],
  projectCwds: Set<string>,
): WasteFinding | null {
  const configured = loadMcpConfigs(projectCwds)
  if (configured.size === 0) return null

  const calledServers = new Set<string>()
  for (const call of calls) {
    if (!call.name.startsWith('mcp__')) continue
    const seg = call.name.split('__')[1]
    if (seg) calledServers.add(seg)
  }
  for (const p of projects) {
    for (const s of p.sessions) {
      for (const server of Object.keys(s.mcpBreakdown)) calledServers.add(server)
    }
  }

  const now = Date.now()
  const unused: string[] = []
  const unusedNormalized: string[] = []
  for (const entry of configured.values()) {
    if (calledServers.has(entry.normalized)) continue
    if (entry.mtime > 0 && now - entry.mtime < MCP_NEW_CONFIG_GRACE_MS) continue
    unused.push(entry.original)
    unusedNormalized.push(entry.normalized)
  }

  if (unused.length === 0) return null

  const totalSessions = projects.reduce((s, p) => s + p.sessions.length, 0)
  const schemaTokensPerSession = unused.length * TOOLS_PER_MCP_SERVER * TOKENS_PER_MCP_TOOL
  const tokensSaved = schemaTokensPerSession * Math.max(totalSessions, 1)

  return {
    title: `${unused.length} MCP server${unused.length > 1 ? 's' : ''} configured but never used`,
    explanation: `Never called in this period: ${unused.join(', ')}. Each server loads ~${TOOLS_PER_MCP_SERVER * TOKENS_PER_MCP_TOOL} tokens of tool schema into every session.`,
    impact: unused.length >= UNUSED_MCP_HIGH_THRESHOLD ? 'high' : 'medium',
    tokensSaved,
    fix: {
      type: 'command',
      label: `Remove unused server${unused.length > 1 ? 's' : ''}:`,
      text: unused.map(s => `claude mcp remove ${s}`).join('\n'),
    },
    alternativeFix: {
      type: 'settings-json',
      label: `Or deny via settings.json (keeps the server configured, blocks its tools):`,
      patch: {
        permissions: { deny: unusedNormalized.map(n => `mcp__${n}__*`) },
      },
      savingsTokens: tokensSaved,
    },
  }
}

export function detectBloatedClaudeMd(projectCwds: Set<string>): WasteFinding | null {
  const bloated: { path: string; expandedLines: number; imports: number }[] = []

  for (const cwd of projectCwds) {
    for (const name of ['CLAUDE.md', '.claude/CLAUDE.md']) {
      const fullPath = join(cwd, name)
      if (!existsSync(fullPath)) continue
      const { totalLines, importedFiles } = expandImports(fullPath, new Set(), 0)
      if (totalLines > CLAUDEMD_HEALTHY_LINES) {
        bloated.push({ path: `${shortHomePath(cwd)}/${name}`, expandedLines: totalLines, imports: importedFiles })
      }
    }
  }

  if (bloated.length === 0) return null

  const sorted = bloated.sort((a, b) => b.expandedLines - a.expandedLines)
  const worst = sorted[0]
  const totalExtraLines = sorted.reduce((s, b) => s + (b.expandedLines - CLAUDEMD_HEALTHY_LINES), 0)
  const tokensSaved = totalExtraLines * CLAUDEMD_TOKENS_PER_LINE

  const list = sorted.slice(0, TOP_ITEMS_PREVIEW).map(b => {
    const importNote = b.imports > 0 ? ` with ${b.imports} @-import${b.imports > 1 ? 's' : ''}` : ''
    return `${b.path} (${b.expandedLines} lines${importNote})`
  }).join(', ')

  return {
    title: `Your CLAUDE.md is too long`,
    explanation: `${list}. CLAUDE.md plus all @-imported files load into every API call. Trimming below ${CLAUDEMD_HEALTHY_LINES} lines saves ~${formatTokens(tokensSaved)} tokens per call.`,
    impact: worst.expandedLines > CLAUDEMD_HIGH_THRESHOLD_LINES ? 'high' : 'medium',
    tokensSaved,
    fix: {
      type: 'paste',
      label: 'Ask Claude to trim it:',
      text: `Review CLAUDE.md and all @-imported files. Cut total expanded content to under ${CLAUDEMD_HEALTHY_LINES} lines. Remove anything Claude can figure out from the code itself. Keep only rules, gotchas, and non-obvious conventions.`,
    },
  }
}

const READ_TOOL_NAMES = new Set(['Read', 'Grep', 'Glob', 'FileReadTool', 'GrepTool', 'GlobTool'])
const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'FileEditTool', 'FileWriteTool', 'NotebookEdit'])

export function detectLowReadEditRatio(calls: ToolCall[]): WasteFinding | null {
  let reads = 0
  let edits = 0
  let recentEdits = 0
  let recentReads = 0
  for (const call of calls) {
    if (READ_TOOL_NAMES.has(call.name)) {
      reads++
      if (call.recent) recentReads++
    } else if (EDIT_TOOL_NAMES.has(call.name)) {
      edits++
      if (call.recent) recentEdits++
    }
  }

  if (edits < MIN_EDITS_FOR_RATIO) return null
  const ratio = reads / edits
  if (ratio >= HEALTHY_READ_EDIT_RATIO) return null

  const impact: Impact = ratio < LOW_RATIO_HIGH_THRESHOLD ? 'high' : ratio < LOW_RATIO_MEDIUM_THRESHOLD ? 'medium' : 'low'
  const extraReadsNeeded = Math.max(Math.round(edits * HEALTHY_READ_EDIT_RATIO) - reads, 0)
  const tokensSaved = extraReadsNeeded * AVG_TOKENS_PER_READ

  let trend: Trend | 'resolved' = 'active'
  if (recentEdits >= MIN_EDITS_FOR_RATIO) {
    const recentRatio = recentReads / recentEdits
    if (recentRatio >= HEALTHY_READ_EDIT_RATIO) trend = 'resolved'
    else if (recentRatio > ratio * (1 / IMPROVING_THRESHOLD)) trend = 'improving'
  }
  if (trend === 'resolved') return null

  return {
    title: 'Claude edits more than it reads',
    explanation: `Claude made ${reads} reads and ${edits} edits (ratio ${ratio.toFixed(1)}:1). A healthy ratio is ${HEALTHY_READ_EDIT_RATIO}+ reads per edit. Editing without reading leads to retries and wasted tokens.`,
    impact,
    tokensSaved,
    fix: {
      type: 'paste',
      label: 'Add to your CLAUDE.md:',
      text: 'Before editing any file, read it first. Before modifying a function, grep for all callers. Research before you edit.',
    },
    trend,
  }
}

const DEFAULT_CACHE_BASELINE_TOKENS = 50_000
const CACHE_BASELINE_QUANTILE = 0.25
const CACHE_BLOAT_MULTIPLIER = 1.4
const CACHE_VERSION_MIN_SAMPLES = 5
const CACHE_VERSION_DIFF_THRESHOLD = 10_000

function computeBudgetAwareCacheBaseline(projects: ProjectSummary[]): number {
  const sessions = projects.flatMap(p => p.sessions)
  if (sessions.length === 0) return DEFAULT_CACHE_BASELINE_TOKENS
  const cacheWrites = sessions.map(s => s.totalCacheWriteTokens).filter(n => n > 0)
  if (cacheWrites.length < MIN_API_CALLS_FOR_CACHE) return DEFAULT_CACHE_BASELINE_TOKENS
  const sorted = cacheWrites.sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length * CACHE_BASELINE_QUANTILE)] || DEFAULT_CACHE_BASELINE_TOKENS
}

export function detectCacheBloat(apiCalls: ApiCallMeta[], projects: ProjectSummary[], dateRange?: DateRange): WasteFinding | null {
  if (apiCalls.length < MIN_API_CALLS_FOR_CACHE) return null

  const sorted = apiCalls.map(c => c.cacheCreationTokens).sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const baseline = computeBudgetAwareCacheBaseline(projects)
  const bloatThreshold = baseline * CACHE_BLOAT_MULTIPLIER

  if (median < bloatThreshold) return null

  const recentCalls = apiCalls.filter(c => c.recent)
  const totalBloated = apiCalls.filter(c => c.cacheCreationTokens > bloatThreshold).length
  const recentBloated = recentCalls.filter(c => c.cacheCreationTokens > bloatThreshold).length
  const trend = sessionTrend(recentBloated, totalBloated, dateRange, recentCalls.length > 0)
  if (trend === 'resolved') return null

  const versionCounts = new Map<string, { total: number; count: number }>()
  for (const call of apiCalls) {
    if (!call.version) continue
    const entry = versionCounts.get(call.version) ?? { total: 0, count: 0 }
    entry.total += call.cacheCreationTokens
    entry.count++
    versionCounts.set(call.version, entry)
  }
  const versionAvgs = [...versionCounts.entries()]
    .filter(([, d]) => d.count >= CACHE_VERSION_MIN_SAMPLES)
    .map(([v, d]) => ({ version: v, avg: Math.round(d.total / d.count) }))
    .sort((a, b) => b.avg - a.avg)

  const excess = median - baseline
  const tokensSaved = excess * apiCalls.length

  let versionNote = ''
  if (versionAvgs.length >= 2) {
    const [high, ...rest] = versionAvgs
    const low = rest[rest.length - 1]
    if (high.avg - low.avg > CACHE_VERSION_DIFF_THRESHOLD) {
      versionNote = ` Version ${high.version} averages ${formatTokens(high.avg)} vs ${low.version} at ${formatTokens(low.avg)}.`
    }
  }

  return {
    title: 'Session warmup is unusually large',
    explanation: `Median cache_creation per call is ${formatTokens(median)} tokens, about ${formatTokens(excess)} above your baseline of ${formatTokens(baseline)}.${versionNote}`,
    impact: excess > CACHE_EXCESS_HIGH_THRESHOLD ? 'high' : 'medium',
    tokensSaved,
    fix: {
      type: 'paste',
      label: 'Check for recent Claude Code updates or heavy MCP/skill additions. As a workaround (not officially supported):',
      text: 'export ANTHROPIC_CUSTOM_HEADERS=\'User-Agent: claude-cli/2.1.98 (external, sdk-cli)\'',
    },
    trend,
  }
}

// No settings-json alternativeFix here (unlike detectGhostSkills/detectUnusedMcp
// below): researched against both the official Claude Code settings docs and
// the aihero.dev article that inspired this whole advisor (2026-08-05) — there
// is no documented per-custom-agent suppression key (no "agentOverrides" or
// equivalent analogous to skillOverrides). Custom agents are plain markdown
// files with no known per-item settings.json toggle; inventing one here would
// silently write a key Claude Code doesn't understand into the user's real
// settings.json. The only remediation for a ghost agent stays the existing
// `command`-type archive fix (mv to .archived/) below.
export async function detectGhostAgents(calls: ToolCall[]): Promise<WasteFinding | null> {
  const defined = await listMarkdownFiles(join(homedir(), '.claude', 'agents'))
  if (defined.length === 0) return null

  const invoked = new Set<string>()
  for (const call of calls) {
    if (call.name !== 'Agent' && call.name !== 'Task') continue
    const subType = call.input.subagent_type as string | undefined
    if (subType) invoked.add(subType)
  }

  const ghosts = defined.filter(name => !invoked.has(name))
  if (ghosts.length === 0) return null

  const tokensSaved = ghosts.length * TOKENS_PER_AGENT_DEF
  const list = ghosts.slice(0, GHOST_NAMES_PREVIEW).join(', ') + (ghosts.length > GHOST_NAMES_PREVIEW ? `, +${ghosts.length - GHOST_NAMES_PREVIEW} more` : '')

  return {
    title: `${ghosts.length} custom agent${ghosts.length > 1 ? 's' : ''} you never use`,
    explanation: `Defined in ~/.claude/agents/ but never invoked in this period: ${list}. Each adds ~${TOKENS_PER_AGENT_DEF} tokens to the Task tool schema on every session.`,
    impact: ghosts.length >= GHOST_AGENTS_HIGH_THRESHOLD ? 'high' : ghosts.length >= GHOST_AGENTS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    fix: {
      type: 'command',
      label: `Archive unused agent${ghosts.length > 1 ? 's' : ''}:`,
      text: ghosts.slice(0, GHOST_CLEANUP_COMMANDS_LIMIT).map(name => `mv ~/.claude/agents/${name}.md ~/.claude/agents/.archived/`).join('\n'),
    },
  }
}

export async function detectGhostSkills(calls: ToolCall[]): Promise<WasteFinding | null> {
  const defined = await listSkillDirs(join(homedir(), '.claude', 'skills'))
  if (defined.length === 0) return null

  const invoked = new Set<string>()
  for (const call of calls) {
    if (call.name !== 'Skill') continue
    const skillName = (call.input.skill as string) || (call.input.name as string)
    if (skillName) invoked.add(skillName)
  }

  const ghosts = defined.filter(name => !invoked.has(name))
  if (ghosts.length === 0) return null

  const tokensSaved = ghosts.length * TOKENS_PER_SKILL_DEF
  const list = ghosts.slice(0, GHOST_NAMES_PREVIEW).join(', ') + (ghosts.length > GHOST_NAMES_PREVIEW ? `, +${ghosts.length - GHOST_NAMES_PREVIEW} more` : '')

  return {
    title: `${ghosts.length} skill${ghosts.length > 1 ? 's' : ''} you never use`,
    explanation: `In ~/.claude/skills/ but not invoked this period: ${list}. Each adds ~${TOKENS_PER_SKILL_DEF} tokens of metadata to every session.`,
    impact: ghosts.length >= GHOST_SKILLS_HIGH_THRESHOLD ? 'high' : ghosts.length >= GHOST_SKILLS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    fix: {
      type: 'command',
      label: `Archive unused skill${ghosts.length > 1 ? 's' : ''}:`,
      text: ghosts.slice(0, GHOST_CLEANUP_COMMANDS_LIMIT).map(name => `mv ~/.claude/skills/${name} ~/.claude/skills/.archived/`).join('\n'),
    },
    alternativeFix: {
      type: 'settings-json',
      label: `Or disable via settings.json (keeps the files, drops them from context):`,
      patch: {
        skillOverrides: Object.fromEntries(ghosts.map(name => [name, 'off'])),
      },
      savingsTokens: tokensSaved,
    },
  }
}

// Anthropic's own bundled skills/workflows (distinct from the custom skills
// detectGhostSkills above tracks under ~/.claude/skills/) aren't enumerable
// as files this codebase can list — Claude Code ships them internally with no
// user-visible directory. So instead of a per-skill ghost list, this detects
// the all-or-nothing signal `disableBundledSkills` actually gates on: did
// this period's Skill-tool activity ever resolve to something outside the
// user's own custom skill directory? If every invocation resolved to a
// custom skill, that's evidence none of the bundled catalogue was used.
//
// Known limitation (disclosed, not fixed): a marketplace/plugin skill (e.g.
// "craftflow:code-review-patterns", served from a plugin cache directory, not
// ~/.claude/skills/) is indistinguishable from a genuinely bundled skill by
// this check alone — both fail the "is it in the custom dir" test. That
// means plugin-skill usage is treated as "bundled skill used" and suppresses
// the recommendation. This is a safe failure direction (under-recommends,
// never risks disabling a catalogue the user actually relies on) but is not
// full plugin-aware precision.
export async function detectUnusedBundledSkills(calls: ToolCall[]): Promise<WasteFinding | null> {
  const skillCalls = calls.filter(c => c.name === 'Skill')
  if (skillCalls.length === 0) return null // no Skill activity this period — no evidence either way

  // A single-session's worth of Skill activity is too weak a corroboration for an
  // all-or-nothing, catalogue-wide recommendation like disableBundledSkills — require
  // evidence spanning at least 2 distinct sessions before proceeding.
  const distinctSessions = new Set(skillCalls.map(c => c.sessionId))
  if (distinctSessions.size < 2) return null

  const customSkillNames = new Set(await listCustomSkillDirs(join(homedir(), '.claude', 'skills')))

  const invokedNames = skillCalls
    .map(c => (c.input.skill as string) || (c.input.name as string))
    .filter((name): name is string => !!name)
  if (invokedNames.length === 0) return null // couldn't extract any skill name — no evidence

  const usedNonCustom = invokedNames.some(name => !customSkillNames.has(name))
  if (usedNonCustom) return null // at least one bundled/plugin skill was actually used — keep the catalogue

  return {
    title: 'Bundled skills never used this period',
    explanation: `Every Skill invocation this period resolved to a custom skill in ~/.claude/skills/ — none of Anthropic's bundled skills or workflow shortcuts were used. disableBundledSkills removes the entire bundled catalogue from every session's context.`,
    impact: 'medium',
    tokensSaved: BUNDLED_SKILLS_TOKENS_ESTIMATE,
    fix: {
      type: 'settings-json',
      label: 'Disable the bundled skill catalogue via settings.json:',
      patch: { disableBundledSkills: true },
      savingsTokens: BUNDLED_SKILLS_TOKENS_ESTIMATE,
    },
  }
}

// Same absence-of-mechanism finding as detectGhostAgents above applies here, with one
// caveat specific to commands: whether a per-custom-command suppression key exists is
// not yet verified live. Official Claude Code docs suggest custom commands were merged
// into the skill system, so `skillOverrides` may govern them too — but this is
// unconfirmed and deferred to a future pass, not implemented here. Until verified, only
// the existing `command`-type archive fix (mv to .archived/) below is offered.
export async function detectGhostCommands(userMessages: string[]): Promise<WasteFinding | null> {
  const defined = await listMarkdownFiles(join(homedir(), '.claude', 'commands'))
  if (defined.length === 0) return null

  const invoked = new Set<string>()
  for (const msg of userMessages) {
    COMMAND_PATTERN.lastIndex = 0
    for (const m of msg.matchAll(COMMAND_PATTERN)) {
      const name = (m[1] || m[2] || '').trim()
      if (name) invoked.add(name)
    }
  }

  const ghosts = defined.filter(name => !invoked.has(name))
  if (ghosts.length === 0) return null

  const tokensSaved = ghosts.length * TOKENS_PER_COMMAND_DEF
  const list = ghosts.slice(0, GHOST_NAMES_PREVIEW).join(', ') + (ghosts.length > GHOST_NAMES_PREVIEW ? `, +${ghosts.length - GHOST_NAMES_PREVIEW} more` : '')

  return {
    title: `${ghosts.length} slash command${ghosts.length > 1 ? 's' : ''} you never use`,
    explanation: `In ~/.claude/commands/ but not referenced this period: ${list}. Each adds ~${TOKENS_PER_COMMAND_DEF} tokens of definition per session.`,
    impact: ghosts.length >= GHOST_COMMANDS_MEDIUM_THRESHOLD ? 'medium' : 'low',
    tokensSaved,
    fix: {
      type: 'command',
      label: `Archive unused command${ghosts.length > 1 ? 's' : ''}:`,
      text: ghosts.slice(0, GHOST_CLEANUP_COMMANDS_LIMIT).map(name => `mv ~/.claude/commands/${name}.md ~/.claude/commands/.archived/`).join('\n'),
    },
  }
}

// NOT IMPLEMENTED (disclosed descoping, not silently dropped): "unused
// built-in tools -> permissions.deny" from the Thread A plan
// (docs/plans/2026-08-04-context-economy-build-plan.md). The mechanism
// itself is real and confirmed (a bare tool name in permissions.deny, e.g.
// "NotebookEdit", drops the tool definition from every session's payload,
// not just its execution) — this codebase's own ToolCall[] session-scan
// stream could tell us which built-in tool names were actually called,
// mirroring detectGhostAgents/detectGhostSkills above. What's missing is a
// SAFE candidate list: correctly implementing this needs (1) an accurate,
// version-tracked enumeration of Claude Code's current built-in tool names
// (no such list exists anywhere in this codebase — context-usage.ts's
// BUILT_IN_TOOL_COUNT is a flat count, not a name list) and (2) a curated
// "never suggest denying" allowlist of core tools (Read/Write/Edit/Bash/
// Task/Skill at minimum) whose omission would let this advisor recommend a
// patch that locks a user out of Claude Code operating at all. Getting
// either list wrong is a correctness/safety risk, not just an inconvenience
// — building and maintaining both lists is out of this round's reasonable
// scope. Descoped and disclosed rather than guessed.

export function detectBashBloat(): WasteFinding | null {
  const profileLimit = readShellProfileLimit()
  const envLimit = process.env['BASH_MAX_OUTPUT_LENGTH']
  const configured = profileLimit ?? (envLimit ? parseInt(envLimit, 10) : null)

  if (configured !== null && configured <= BASH_RECOMMENDED_LIMIT) return null

  const limit = configured ?? BASH_DEFAULT_LIMIT
  const extraChars = limit - BASH_RECOMMENDED_LIMIT
  const tokensSaved = Math.round(extraChars * BASH_TOKENS_PER_CHAR)

  return {
    title: 'Shrink bash output limit',
    explanation: `Your bash output cap is ${(limit / 1000).toFixed(0)}K chars (${configured ? 'configured' : 'default'}). Most output fits in ${(BASH_RECOMMENDED_LIMIT / 1000).toFixed(0)}K. The extra ~${formatTokens(tokensSaved)} tokens per bash call is trailing noise.`,
    impact: 'medium',
    tokensSaved,
    fix: {
      type: 'paste',
      label: 'Add to ~/.zshrc or ~/.bashrc:',
      text: `export BASH_MAX_OUTPUT_LENGTH=${BASH_RECOMMENDED_LIMIT}`,
    },
  }
}
