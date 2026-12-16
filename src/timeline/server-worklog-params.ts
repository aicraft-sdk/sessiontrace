// Query-parameter validation for the work log routes (SPEC-0028 FR-012). Pure:
// every function takes URLSearchParams and returns either the parsed values or
// a generic 400 message (never an echo of the input, never a path).
import type { InsightsRange, SessionSourceFilter } from '../worklog/types.js'
import { parseDateParam } from '../worklog/time.js'

export const MAX_HIDDEN_KEYS = 200
export const MAX_HIDDEN_KEY_CHARS = 1024
/** Total encoded `hidden=` bytes; keeps the request line well under Node's 16KB header limit. */
export const MAX_HIDDEN_ENCODED_BYTES = 8000

/** Accepted years: wide enough for any real history, narrow enough that week and day arithmetic never overflows a four-digit year. */
export const MIN_YEAR = 1970
export const MAX_YEAR = 2100
const yearOk = (d: { y: number }): boolean => d.y >= MIN_YEAR && d.y <= MAX_YEAR

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

export interface ViewParams { hidden: string[]; includeUnattributed: boolean; source?: SessionSourceFilter }

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })

/** Repeated `hidden=` params, so keys may contain commas. Null when over the caps. */
function parseHidden(params: URLSearchParams): string[] | null {
  const keys = params.getAll('hidden').filter(Boolean)
  if (keys.length > MAX_HIDDEN_KEYS || keys.some((k) => k.length > MAX_HIDDEN_KEY_CHARS)) return null
  const encoded = keys.reduce((n, k) => n + '&hidden='.length + encodeURIComponent(k).length, 0)
  if (encoded > MAX_HIDDEN_ENCODED_BYTES) return null
  return keys
}

/** `includeUnattributed` (0/1, at most once) and the `hidden` caps: shared by day, week and insights. */
function parseView(params: URLSearchParams): Parsed<ViewParams> {
  const flags = params.getAll('includeUnattributed')
  if (flags.length > 1 || (flags.length === 1 && flags[0] !== '0' && flags[0] !== '1')) return fail('includeUnattributed must be 0 or 1')
  const hidden = parseHidden(params)
  if (!hidden) return fail(`at most ${MAX_HIDDEN_KEYS} hidden keys of ${MAX_HIDDEN_KEY_CHARS} characters and ${MAX_HIDDEN_ENCODED_BYTES} encoded bytes in total`)
  const sources = params.getAll('source')
  if (sources.length > 1 || (sources.length === 1 && sources[0] !== 'claude' && sources[0] !== 'cursor')) return fail('source must be claude or cursor')
  const value: ViewParams = { hidden, includeUnattributed: flags[0] === '1' }
  if (sources[0]) value.source = sources[0] as SessionSourceFilter
  return { ok: true, value }
}

/** day.json: `date` (valid YYYY-MM-DD, default today) is checked before the view parameters. */
export function parseDayParams(params: URLSearchParams): Parsed<ViewParams & { date: string | null }> {
  const all = params.getAll('date')
  const raw = all[0] ?? null
  const date = raw === null ? null : parseDateParam(raw)
  if (all.length > 1 || (raw !== null && !date)) return fail('date must be a valid YYYY-MM-DD')
  if (date && !yearOk(date)) return fail(`date year must be between ${MIN_YEAR} and ${MAX_YEAR}`)
  const view = parseView(params)
  return view.ok ? { ok: true, value: { ...view.value, date: date?.date ?? null } } : view
}

/** week.json: `start` is any valid date of the wanted week (default: this week); the service normalizes it to Monday. */
export function parseWeekParams(params: URLSearchParams): Parsed<ViewParams & { start: string | null }> {
  const raw = params.getAll('start')
  const start = raw.length === 1 ? parseDateParam(raw[0]) : null
  if (raw.length > 1 || (raw.length === 1 && !start)) return fail('start must be a single valid YYYY-MM-DD')
  if (start && !yearOk(start)) return fail(`start year must be between ${MIN_YEAR} and ${MAX_YEAR}`)
  const view = parseView(params)
  return view.ok ? { ok: true, value: { ...view.value, start: start?.date ?? null } } : view
}

const RANGES: readonly string[] = ['7', '30', 'month', '90', 'all']

/** insights.json: `range` 7|30|month|90|all (default 30) and an optional `project` key. */
export function parseInsightsParams(params: URLSearchParams): Parsed<ViewParams & { range: InsightsRange; project: string | undefined }> {
  const ranges = params.getAll('range')
  if (ranges.length > 1 || (ranges.length === 1 && !RANGES.includes(ranges[0]!))) return fail('range must be one of 7, 30, month, 90, all')
  const projects = params.getAll('project')
  if (projects.length > 1 || (projects.length === 1 && (projects[0]!.length < 1 || projects[0]!.length > MAX_HIDDEN_KEY_CHARS))) {
    return fail(`project must be given once and have 1 to ${MAX_HIDDEN_KEY_CHARS} characters`)
  }
  const view = parseView(params)
  if (!view.ok) return view
  return { ok: true, value: { ...view.value, range: (ranges[0] ?? '30') as InsightsRange, project: projects[0] } }
}
