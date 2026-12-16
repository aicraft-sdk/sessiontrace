// Query parameters of /api/craftflow-metrics.json. Both only FILTER workflows that were already collected from the
// configured roots: `path` is never joined to a directory and never read from disk, so it can neither widen nor
// redirect the scan. It is still validated strictly, so a hostile value is a 400 rather than a surprise.
import { HOST_FILTERS, type HostFilter } from './types.js'

export const MAX_PATH_CHARS = 1024
export const MAX_PATH_SEGMENTS = 32

export interface CraftflowParams {
  /** Folder filter as segments ('a/b' -> ['a', 'b']; empty = everything). */
  path: string[]
  host: HostFilter
  /** Only workflows that started at or after this epoch ms (the dashboard's period filter); absent = any time. */
  since?: number
}

export type ParseResult = { ok: true; value: CraftflowParams } | { ok: false; error: string }

const fail = (error: string): ParseResult => ({ ok: false, error })

// What is refused, and why each is safe to refuse: NUL and other control characters cannot be typed into a folder
// name by anyone who wants to see it listed (and would break the log line and the page); a leading "/" is never
// part of a project path (segments are folder names); "." and ".." are never folder names the walk produces.
// What is NOT refused: backslashes and drive-like "C:name" are legal folder names on POSIX, and the filter is only
// compared with already-collected segments, never joined to a path, so they cannot reach the disk.
const BAD_CHARS = /[\u0000-\u001f\u007f]/

export function parseCraftflowParams(params: URLSearchParams): ParseResult {
  const paths = params.getAll('path')
  const hosts = params.getAll('host')
  const sinces = params.getAll('since')
  if (sinces.length > 1) return fail('since given more than once')
  const since = sinces.length === 1 ? Date.parse(sinces[0]!) : undefined
  if (since !== undefined && (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(sinces[0]!) || !Number.isFinite(since))) return fail('since must be an ISO time (YYYY-MM-DDTHH:MM:SSZ)')
  if (paths.length > 1) return fail('path given more than once')
  if (hosts.length > 1) return fail('host given more than once')

  const host = hosts[0] ?? 'all'
  if (!HOST_FILTERS.includes(host as HostFilter)) return fail('host must be one of all, claude-code, cursor, unknown')

  const raw = paths[0] ?? ''
  if (raw.length > MAX_PATH_CHARS) return fail('path too long')
  if (BAD_CHARS.test(raw)) return fail('path contains forbidden characters')
  if (raw.startsWith('/')) return fail('path must be relative')
  const segments = raw.split('/').filter((s) => s !== '')
  if (segments.length > MAX_PATH_SEGMENTS) return fail('path has too many segments')
  if (segments.some((s) => s === '.' || s === '..')) return fail('path must not contain . or .. segments')

  return { ok: true, value: { path: segments, host: host as HostFilter, ...(since !== undefined ? { since } : {}) } }
}
