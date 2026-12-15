import { realpath, stat } from 'fs/promises'
import { discoverAllSessions, getProvider } from '../providers/index.js'
import type { ParsedProviderCall } from '../providers/types.js'
import type {
  ClassifiedTurn,
  DateRange,
  ParsedApiCall,
  ParsedTurn,
  ProjectSummary,
  SessionSummary,
  TokenUsage,
} from '../types.js'
import { classifyTurn } from '../classifier.js'
import { buildSessionSummary, extractMcpTools, scanProjectDirs, unsanitizePath } from './claude.js'
import { estimatedOf } from './estimates.js'
import { readSessions, type SessionMetadataMap } from '../metadata/store.js'
import { parseCursorSources } from './cursor-swr.js'

export function providerCallToTurn(call: ParsedProviderCall): ParsedTurn {
  const tools = call.tools
  const usage: TokenUsage = {
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    cacheCreationInputTokens: call.cacheCreationInputTokens,
    cacheReadInputTokens: call.cacheReadInputTokens,
    cachedInputTokens: call.cachedInputTokens,
    reasoningTokens: call.reasoningTokens,
    webSearchRequests: call.webSearchRequests,
  }

  const apiCall: ParsedApiCall = {
    provider: call.provider,
    model: call.model,
    usage,
    costUSD: call.costUSD,
    tools,
    mcpTools: extractMcpTools(tools),
    hasAgentSpawn: tools.includes('Agent'),
    hasPlanMode: tools.includes('EnterPlanMode'),
    speed: call.speed,
    timestamp: call.timestamp,
    bashCommands: call.bashCommands,
    deduplicationKey: call.deduplicationKey,
    ...(call.costIsEstimated ? { costIsEstimated: true } : {}),
  }

  return {
    userMessage: call.userMessage,
    assistantCalls: [apiCall],
    timestamp: call.timestamp,
    sessionId: call.sessionId,
  }
}

/**
 * Last-modified time of a source for the date-range pre-filter. Cursor's rows stay in `state.vscdb-wal` until a
 * checkpoint, so its freshest write is the newer of the main file and the -wal (named after the REAL path). A -wal
 * that cannot be examined (anything but "not there") means "cannot rule it out": the source is then read.
 * Throws when the main file cannot be examined; the caller treats that as "may contain data".
 */
export async function sourceMtimeMs(path: string, providerName: string): Promise<number> {
  const main = (await stat(path)).mtimeMs
  if (providerName !== 'cursor') return main
  try {
    return Math.max(main, (await stat(`${await realpath(path)}-wal`)).mtimeMs)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? main : Number.POSITIVE_INFINITY
  }
}

export async function parseProviderSources(
  providerName: string,
  sources: Array<{ path: string; project: string }>,
  seenKeys: Set<string>,
  dateRange?: DateRange,
): Promise<ProjectSummary[]> {
  const provider = await getProvider(providerName)
  if (!provider) return []

  const sessionMap = new Map<string, { project: string; turns: ClassifiedTurn[] }>()

  for (const source of sources) {
    if (dateRange) {
      try {
        if ((await sourceMtimeMs(source.path, providerName)) < dateRange.start.getTime()) continue
      } catch { /* fall through; treat unknown stat as "may contain data" */ }
    }
    const lookbackStart = dateRange
      ? dateRange.start.toISOString()
      : new Date(Date.now() - 35 * 86400_000).toISOString()
    const parser = provider.createSessionParser(
      { path: source.path, project: source.project, provider: providerName },
      seenKeys,
      { lookbackStart },
    )

    for await (const call of parser.parse()) {
      if (dateRange) {
        if (!call.timestamp) continue
        const ts = new Date(call.timestamp)
        if (ts < dateRange.start || ts > dateRange.end) continue
      }

      const turn = providerCallToTurn(call)
      const classified = classifyTurn(turn)
      const project = call.project ?? source.project
      const key = `${providerName}:${call.sessionId}:${project}`

      const existing = sessionMap.get(key)
      if (existing) {
        existing.turns.push(classified)
      } else {
        sessionMap.set(key, { project, turns: [classified] })
      }
    }
  }

  const projectMap = new Map<string, SessionSummary[]>()
  for (const [key, { project, turns }] of sessionMap) {
    const sessionId = key.split(':')[1] ?? key
    const session = buildSessionSummary(sessionId, project, turns)
    if (session.apiCalls > 0) {
      const existing = projectMap.get(project) ?? []
      existing.push(session)
      projectMap.set(project, existing)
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

const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 10
const sessionCache = new Map<string, { data: ProjectSummary[]; ts: number }>()

// Phase 02: cached tag lookup. parseAllSessions can be called many times in
// a single dashboard render (auto-refresh, period switches); we don't want
// to re-read the JSON metadata file on every call. 60s TTL matches the
// session cache; the user-perceived delay between tagging and seeing the
// tag in the dashboard is bounded by this TTL.
let tagMapCache: { map: SessionMetadataMap; ts: number } | null = null
async function getTagMap(): Promise<SessionMetadataMap> {
  const now = Date.now()
  if (tagMapCache && now - tagMapCache.ts < CACHE_TTL_MS) return tagMapCache.map
  // Defensive: readSessions never throws (returns {} on failure). Capture
  // must never fail because of metadata, so we treat the worst case
  // (corrupt/missing metadata) as "no tagged sessions" silently.
  const map = await readSessions()
  tagMapCache = { map, ts: now }
  return map
}

// Test/internal: clear the tag-map cache (used between tests so each one
// reads fresh metadata). Not exported in public API surface.
export function _resetTagMapCacheForTesting(): void {
  tagMapCache = null
}

// Public: clears the module-level parseAllSessions cache so the next call
// re-parses from disk. Call this after a successful tag write so the
// dashboard and report commands see fresh data immediately (instead of
// waiting up to 60 seconds for the TTL to expire).
export function clearSessionCache(): void {
  sessionCache.clear()
  tagMapCache = null
}

// Live progress reporter for the current parseAllSessions run. Mutable on
// purpose so the SSE handler in server-progress.ts can poll it cheaply.
// `parsing` is true while at least one parse is in flight, `total` is the
// number of sources discovered for the most recent run, `done` is how many
// of those sources have been fully consumed.
export const parseProgress: { parsing: boolean; done: number; total: number } = {
  parsing: false,
  done: 0,
  total: 0,
}

// Per-key in-flight coalescing: two calls with the same cache key share a
// single underlying parse, so a refresh and a sidebar re-render don't both
// pay the same disk-read cost. Different keys (e.g. different date ranges
// or provider filters) keep their own in-flight promise so they don't
// block each other.
const inFlight = new Map<string, Promise<ProjectSummary[]>>()

function cacheKey(dateRange?: DateRange, providerFilter?: string, nonBlockingCursor = false): string {
  const s = dateRange ? `${dateRange.start.getTime()}:${dateRange.end.getTime()}` : 'none'
  // a non-blocking caller may be answered without Cursor: it must not share an in-flight call with a blocking one
  return `${s}:${providerFilter ?? 'all'}${nonBlockingCursor ? ':nb' : ''}`
}

function cachePut(key: string, data: ProjectSummary[]) {
  const now = Date.now()
  for (const [k, v] of sessionCache) {
    if (now - v.ts > CACHE_TTL_MS) sessionCache.delete(k)
  }
  if (sessionCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = [...sessionCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0]
    if (oldest) sessionCache.delete(oldest[0])
  }
  sessionCache.set(key, { data, ts: now })
}

export interface ParseAllOptions {
  /**
   * Serve only: answer without Cursor (reported as loading) while its first parse runs in the background. Every
   * other caller leaves it unset and gets complete Cursor results, waiting for them if needed.
   */
  nonBlockingCursor?: boolean
}

export async function parseAllSessions(dateRange?: DateRange, providerFilter?: string, opts: ParseAllOptions = {}): Promise<ProjectSummary[]> {
  const nonBlockingCursor = opts.nonBlockingCursor === true
  const key = cacheKey(dateRange, providerFilter, nonBlockingCursor)
  const cached = sessionCache.get(key)
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data

  const existingFlight = inFlight.get(key)
  if (existingFlight) return existingFlight

  const flight = (async (): Promise<ProjectSummary[]> => {
    parseProgress.parsing = true
    parseProgress.done = 0
    parseProgress.total = 0
    try {
      let cursorLoadingNow = false
      const seenMsgIds = new Set<string>()
      const seenKeys = new Set<string>()
      const allSources = await discoverAllSessions(providerFilter)
      parseProgress.total = allSources.length

      const claudeSources = allSources.filter(s => s.provider === 'claude')
      const nonClaudeSources = allSources.filter(s => s.provider !== 'claude')

      const claudeDirs = claudeSources.map(s => ({ path: s.path, name: s.project }))
      const claudeProjects = await scanProjectDirs(claudeDirs, seenMsgIds, dateRange)
      parseProgress.done += claudeSources.length

      const providerGroups = new Map<string, Array<{ path: string; project: string }>>()
      for (const source of nonClaudeSources) {
        const existing = providerGroups.get(source.provider) ?? []
        existing.push({ path: source.path, project: source.project })
        providerGroups.set(source.provider, existing)
      }

      const otherProjects: ProjectSummary[] = []
      for (const [providerName, sources] of providerGroups) {
        let projects: ProjectSummary[]
        if (providerName === 'cursor') {
          const cursor = await parseCursorSources((p, s, r) => parseProviderSources(p, s, new Set<string>(), r), providerName, sources, dateRange, nonBlockingCursor)
          projects = cursor.data
          cursorLoadingNow ||= cursor.loading
        } else {
          projects = await parseProviderSources(providerName, sources, seenKeys, dateRange)
        }
        otherProjects.push(...projects)
        parseProgress.done += sources.length
      }

      const mergedMap = new Map<string, ProjectSummary>()
      for (const p of [...claudeProjects, ...otherProjects]) {
        const existing = mergedMap.get(p.project)
        if (existing) {
          existing.sessions.push(...p.sessions)
          existing.totalCostUSD += p.totalCostUSD
          if (p.estimatedCostUSD) existing.estimatedCostUSD = (existing.estimatedCostUSD ?? 0) + p.estimatedCostUSD
          existing.totalApiCalls += p.totalApiCalls
        } else {
          mergedMap.set(p.project, { ...p })
        }
      }

      // Phase 02: merge user-defined tags from ~/.config/tokentracker/sessions.json
      // into each SessionSummary. Cheap O(1) lookup per session.
      const tagMap = await getTagMap()
      for (const project of mergedMap.values()) {
        for (const session of project.sessions) {
          const meta = tagMap[session.sessionId]
          if (meta && meta.tags.length > 0) {
            session.tags = [...meta.tags].sort()
          }
        }
      }

      const result = Array.from(mergedMap.values()).sort((a, b) => b.totalCostUSD - a.totalCostUSD)
      // An answer given while Cursor was still loading is not remembered: the next request must include Cursor.
      if (!cursorLoadingNow) cachePut(key, result)
      return result
    } finally {
      // Yield once via setImmediate before clearing the flag so any progress
      // sampler that queued its own setImmediate before parseAllSessions ran
      // (FIFO) gets to observe parsing=true at least once. In production this
      // is moot because real disk I/O introduces natural macrotask breaks; it
      // matters for unit tests where every dependency is mocked and the whole
      // flight would otherwise collapse into a single microtask burst.
      await new Promise<void>((r) => setImmediate(r))
      parseProgress.parsing = false
      inFlight.delete(key)
    }
  })()

  inFlight.set(key, flight)
  return flight
}

/** Test seam: drops only the 60 s outer result cache (Cursor's own state stays). */
export function clearOuterCacheForTesting(): void {
  sessionCache.clear()
}

export { isCursorLoading, pendingCursorRefreshes, resetCursorStateForTesting, setCursorRefreshTimingForTesting } from './cursor-swr.js'
