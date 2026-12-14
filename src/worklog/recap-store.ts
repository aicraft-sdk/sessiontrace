import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RecapCli } from './recap-cli.js'

// Persistent recap cache (FR-010): `{[date|projectKey]: entry}` in worklog-recaps-v1.json.
// Entries hold recap text only (already scrubbed and validated), a failure marker, or both
// absent never. The file is a cache: unreadable or corrupt content is rebuilt, and a read or
// write that fails for ANY reason (ENOENT, a full disk, a read-only dir, ERR_FS_FILE_TOO_LARGE,
// ...) is a cache miss that is handed to `onError` and never thrown, because a recap problem
// must not fail a request. A missing file is the normal first run and is not reported.

export const RECAP_STORE_FILE = 'worklog-recaps-v1.json'
const VERSION = 1
const MAX_ENTRIES = 500

export interface RecapEntry {
  /** BC-7 input signature the entry belongs to. */
  signature: string
  cli: RecapCli
  text?: string
  /** Epoch ms of a failed run (cached for 6 h). */
  failedAt?: number
  /** A fixed, client-safe reason (never CLI output or error text). */
  reason?: string
}

export interface RecapStore {
  get(key: string): RecapEntry | undefined
  set(key: string, entry: RecapEntry): void
  size(): number
}

export interface RecapStoreOptions {
  /** Called with every read or write failure (the caller rate-limits its log). */
  onError?: (err: unknown) => void
  /** Test seam for the two fs calls that can fail; defaults to node:fs. */
  fs?: { readFileSync?: typeof readFileSync; writeFileSync?: typeof writeFileSync }
}

function validEntry(v: unknown): v is RecapEntry {
  if (typeof v !== 'object' || v === null) return false
  const e = v as Record<string, unknown>
  return typeof e['signature'] === 'string'
    && (e['cli'] === 'claude' || e['cli'] === 'cursor-agent')
    && (e['text'] === undefined || typeof e['text'] === 'string')
    && (e['failedAt'] === undefined || typeof e['failedAt'] === 'number')
    && (e['reason'] === undefined || typeof e['reason'] === 'string')
}

function load(file: string, opts: RecapStoreOptions): Map<string, RecapEntry> {
  const map = new Map<string, RecapEntry>()
  let raw: string
  try {
    raw = (opts.fs?.readFileSync ?? readFileSync)(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') opts.onError?.(err)
    return map
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return map
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return map
  const doc = parsed as { version?: unknown; entries?: unknown }
  if (doc.version !== VERSION || typeof doc.entries !== 'object' || doc.entries === null || Array.isArray(doc.entries)) return map
  for (const [k, v] of Object.entries(doc.entries)) if (validEntry(v)) map.set(k, v)
  return map
}

function save(file: string, map: Map<string, RecapEntry>, opts: RecapStoreOptions): void {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    ;(opts.fs?.writeFileSync ?? writeFileSync)(tmp, JSON.stringify({ version: VERSION, entries: Object.fromEntries(map) }), { mode: 0o600 })
    renameSync(tmp, file)
  } catch (err) {
    opts.onError?.(err)
    try { unlinkSync(tmp) } catch { /* the temp file may never have been created */ }
  }
}

export function createRecapStore(file: string, opts: RecapStoreOptions = {}): RecapStore {
  let map: Map<string, RecapEntry> | null = null
  const entries = (): Map<string, RecapEntry> => (map ??= load(file, opts))
  return {
    get: (key) => entries().get(key),
    set(key, entry) {
      const m = entries()
      // Delete first so a re-set key is the most recent; the Map then iterates oldest-inserted first.
      m.delete(key)
      m.set(key, entry)
      // Evict by insertion order, never the key just set (a failure marker must keep its damping).
      for (const k of m.keys()) {
        if (m.size <= MAX_ENTRIES) break
        if (k !== key) m.delete(k)
      }
      save(file, m, opts)
    },
    size: () => entries().size,
  }
}
