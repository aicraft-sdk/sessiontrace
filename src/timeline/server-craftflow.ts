// Craftflow workflow metrics route (SPEC-0028 FR-015): GET /api/craftflow-metrics.json?path=a/b&host=all[&since=ISO].
// It returns workflow titles' neighbours (project paths, durations) from the user's project tree, so it follows the
// work log rules: Host, request target, Origin and Sec-Fetch-Site are refused (rejectReason) BEFORE any work, no
// access-control-allow-origin header, generic error text. `path` and `host` only filter what the collector already
// found under the configured roots (see craftflow-metrics/params.ts).
import type { IncomingMessage, ServerResponse } from 'http'
import { aggregate, filterWorkflows, hostCounts, levels, projectRows } from '../craftflow-metrics/aggregate.js'
import { collectCraftflowMetrics } from '../craftflow-metrics/collector.js'
import { loadCraftflowConfig, readCraftflowEnv } from '../craftflow-metrics/deps.js'
import { parseCraftflowParams } from '../craftflow-metrics/params.js'
import { resolveCraftflowRoots, type CraftflowConfigSection, type CraftflowEnvInputs } from '../craftflow-metrics/roots.js'
import type { CollectOptions, CollectResult } from '../craftflow-metrics/types.js'
import { collectMemoized, type Collected } from './server-craftflow-memo.js'
import { getWorklogService, rejectReason, sendPrivateJson } from './server-worklog.js'
import { canReadProjectFolders } from '../project-folders.js'

const ROUTE = '/api/craftflow-metrics.json'

export { resetCraftflowMemoForTest } from './server-craftflow-memo.js'

/** The seams of the route; specs inject them, production uses defaultDeps. */
export interface CraftflowRouteDeps {
  env: () => CraftflowEnvInputs
  config: (env: CraftflowEnvInputs) => Promise<CraftflowConfigSection | undefined>
  /** Work log project keys of the last `days` days (only asked when neither env nor config names roots). */
  discover: (days: number) => Promise<string[]>
  collect: (options: CollectOptions) => Promise<CollectResult>
  now: () => number
  /** Whether project folders may be read (project-folders.ts). Off: nothing is discovered; named roots still work. */
  readFolders?: () => boolean
  /** Memo tuning (defaults: 60 s TTL, 300 s hard max age, 120 s collection timeout); specs shorten them. */
  ttlMs?: number
  hardMaxAgeMs?: number
  timeoutMs?: number
}

const defaultDeps: CraftflowRouteDeps = {
  env: readCraftflowEnv,
  config: loadCraftflowConfig,
  discover: async (days) => (await getWorklogService()).projectKeys(days),
  collect: collectCraftflowMetrics,
  now: () => Date.now(),
}

/** One full resolve-and-collect for the current environment. A discovery failure rejects (never an empty result). */
async function collectOnce(deps: CraftflowRouteDeps, env: CraftflowEnvInputs, config: CraftflowConfigSection | undefined, signal: AbortSignal): Promise<Collected> {
  const discover = (deps.readFolders ?? canReadProjectFolders)() ? deps.discover : async () => []
  const resolved = await resolveCraftflowRoots(config, env, discover)
  const result = await deps.collect({
    scanRoots: resolved.roots,
    exclude: resolved.exclude,
    ...(resolved.maxDepth !== undefined ? { maxDepth: resolved.maxDepth } : {}),
    // Discovered roots are project directories: label them by folder name (a project is never ".").
    disambiguate: resolved.source === 'discovered',
    signal,
  })
  // Excludes that dropped a discovered root did their job although the collector never saw that root.
  const unmatched = result.diagnostics.unmatchedExcludes.filter((e) => !resolved.matchedExcludes.includes(e))
  return { resolved, result: { ...result, diagnostics: { ...result.diagnostics, unmatchedExcludes: unmatched } } }
}

export async function handleCraftflow(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: CraftflowRouteDeps = defaultDeps,
): Promise<boolean> {
  if (url.pathname !== ROUTE) return false
  const refused = rejectReason(req)
  if (refused) {
    sendPrivateJson(res, refused.status, { error: refused.error })
    return true
  }
  if (req.method !== 'GET') {
    sendPrivateJson(res, 405, { error: 'method not allowed' })
    return true
  }
  const params = parseCraftflowParams(url.searchParams)
  if (!params.ok) {
    sendPrivateJson(res, 400, { error: params.error })
    return true
  }
  try {
    // The env values and the config section are read on every request (cheap) and are part of the memo key, so a
    // config edit starts a fresh collection on the next request instead of being served from the memo.
    const env = deps.env()
    const config = await deps.config(env)
    const readFolders = (deps.readFolders ?? canReadProjectFolders)()
    const { resolved, result } = await collectMemoized({ ...deps, keyInput: { env, config, readFolders } }, (signal) => collectOnce(deps, env, config, signal))
    const { path, host, since } = params.value
    // Period filter: a workflow with no start time has no place in a time window, so it is left out of one.
    const inWindow = since === undefined ? result.workflows : result.workflows.filter((w) => w.startTs !== null && Date.parse(w.startTs) >= since)
    const { pathFiltered, filtered } = filterWorkflows(inWindow, path, host)
    sendPrivateJson(res, 200, {
      generatedAt: result.generatedAt,
      roots: result.scanRoots,
      rootsSource: resolved.source,
      projectFolders: { read: readFolders },
      excludeSource: resolved.excludeSource,
      missingRoots: resolved.missingRoots,
      ignoredEntries: resolved.ignoredEntries,
      excludedPaths: result.excludedPaths,
      projectsScanned: result.projectsScanned,
      projectCursorMarkers: result.projectCursorMarkers,
      diagnostics: result.diagnostics,
      levels: levels(inWindow, path),
      aggregate: aggregate(filtered),
      hostCounts: hostCounts(pathFiltered),
      projectRows: projectRows(filtered),
      workflows: filtered,
    })
  } catch (err) {
    console.error('[craftflow] request failed:', err)
    sendPrivateJson(res, 500, { error: 'craftflow metrics unavailable' })
  }
  return true
}
