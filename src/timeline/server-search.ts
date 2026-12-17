// GET /api/session-search.json?q=<text>&period=today|week|30days|month|all&provider=all|claude|cursor&project=<text>
//   &tools=Bash,Read&err=1&limit=100
// Cross-session search over the scanner (see session-search.ts). The route takes one timeline slot, like any scan.
import type { ServerResponse } from 'http'
import { getDateRange } from '../commands/_shared.js'
import { resolveScope } from '../mcp/view.js'
import type { SessionScanner } from './session-scan.js'
import { SearchQueryError, searchSessions, type SessionSearchResult } from './session-search.js'

const PERIODS: ReadonlySet<string> = new Set(['today', 'week', '30days', 'month', 'all'])
const PROVIDERS: ReadonlySet<string> = new Set(['all', 'claude', 'cursor'])

export type SessionSearchPayload = SessionSearchResult & { period: string; provider: string }

export type ParsedSearch =
  | { error: string }
  | { query: string; period: string; provider: 'all' | 'claude' | 'cursor'; project?: string; tools?: string[]; errorsOnly: boolean; limit: number }

export function parseSearchParams(url: URL): ParsedSearch {
  const period = (url.searchParams.get('period') ?? 'week').toLowerCase()
  const provider = (url.searchParams.get('provider') ?? 'all').toLowerCase()
  if (!PERIODS.has(period)) return { error: `period must be one of ${[...PERIODS].join(', ')}; got "${period}"` }
  if (!PROVIDERS.has(provider)) return { error: `provider must be one of ${[...PROVIDERS].join(', ')}; got "${provider}"` }
  const limit = Number(url.searchParams.get('limit') ?? '100')
  const tools = (url.searchParams.get('tools') ?? '').split(',').map((t) => t.trim()).filter(Boolean)
  const project = url.searchParams.get('project')?.trim()
  return {
    query: url.searchParams.get('q') ?? '',
    period,
    provider: provider as 'all' | 'claude' | 'cursor',
    ...(project ? { project } : {}),
    ...(tools.length ? { tools } : {}),
    errorsOnly: url.searchParams.get('err') === '1',
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 300) : 100,
  }
}

/** Throws SearchQueryError for a bad query; the caller answers 400. */
export async function runSessionSearch(
  scanner: Pick<SessionScanner, 'timeline' | 'summaries'>,
  p: Exclude<ParsedSearch, { error: string }>,
  signal: AbortSignal,
): Promise<SessionSearchPayload> {
  const since = p.period === 'all' ? undefined : getDateRange(p.period).range.start.toISOString()
  const result = await searchSessions(
    {
      summaries: () => scanner.summaries(),
      sessionEvents: (id, sig) => scanner.timeline({ session: id }, { signal: sig }),
    },
    {
      query: p.query,
      ...(since ? { since } : {}),
      provider: p.provider,
      ...(p.project ? { scope: resolveScope(p.project, null) } : {}),
      ...(p.tools ? { tools: p.tools } : {}),
      errorsOnly: p.errorsOnly,
      maxResults: p.limit,
      signal,
    },
  )
  return { ...result, period: p.period, provider: p.provider }
}

/** The route: one timeline slot per request, like any scan. */
export async function handleSessionSearch(
  url: URL,
  res: ServerResponse,
  scanner: Pick<SessionScanner, 'timeline' | 'summaries'>,
  acquire: (signal: AbortSignal) => Promise<(() => void) | null>,
  send: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void,
  onLoadError: (err: unknown) => void,
): Promise<void> {
  const parsed = parseSearchParams(url)
  if ('error' in parsed) { send(res, 400, { error: parsed.error }); return }
  const ac = new AbortController()
  res.on('close', () => { if (!res.writableFinished) ac.abort() })
  const release = await acquire(ac.signal)
  if (!release) {
    if (!ac.signal.aborted) send(res, 503, { error: 'timeline scans are busy; retry in a few seconds', code: 'timeline_busy' }, { 'retry-after': '3' })
    return
  }
  try {
    const payload = await runSessionSearch(scanner, parsed, ac.signal)
    if (!ac.signal.aborted) send(res, 200, payload)
  } catch (err) {
    if (err instanceof SearchQueryError) send(res, 400, { error: err.message })
    else if (!ac.signal.aborted) onLoadError(err)
  } finally {
    release()
  }
}
