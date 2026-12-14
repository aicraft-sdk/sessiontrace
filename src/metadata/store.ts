// Session metadata store. JSON-canonical at $TOKENTRACKER_CONFIG_DIR/sessions.json
// (defaults to ~/.config/tokentracker/sessions.json).
//
// Schema (keyed by sessionId):
//   {
//     [sessionId: string]: {
//       tags: string[];      // lowercased + trimmed, max 32 chars each
//       note?: string;       // free-form, optional
//       taggedAt: string;    // ISO timestamp of last write
//     }
//   }
//
// Capture must NEVER fail because of metadata. All read paths are
// defensive: missing file → {}, malformed JSON → {}, non-object root → {}.
//
// Atomic write (tmp + rename) follows the pattern in src/config.ts:42-48.
//
// Concurrency model:
// - In-process: read-modify-write cycles are serialized through a chained
//   promise mutex so two parallel addTags() calls don't clobber each
//   other. Without this, both calls would readSessions() before either
//   wrote, and the second rename would either fail or overwrite.
// - Inter-process: best-effort last-write-wins. The atomic rename means
//   you never see a corrupt file, but two concurrent processes can drop
//   each other's writes. Acceptable for a metadata-only store.

import { readFile, writeFile, mkdir, rename, lstat, unlink } from 'fs/promises'
import { join } from 'path'
import { warn } from '../fs-utils.js'
import { configDir } from '../paths.js'

export type SessionMetadata = {
  tags: string[]
  note?: string
  taggedAt: string
}

export type SessionMetadataMap = Record<string, SessionMetadata>

// Public: returns the canonical metadata file path. Exposed for tests
// that want to inspect the on-disk artifact directly.
export function getMetadataPath(): string {
  return join(configDir(), 'sessions.json')
}

// Normalize a single tag: lowercase + trim. Returns null if empty after
// trim, or if longer than 32 chars after trim. Callers are responsible
// for surfacing rejection messages.
export function normalizeTag(input: string): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > 32) return null
  return trimmed.toLowerCase()
}

// HIGH-4: module-level flag to track whether the last read was a parse error.
// When true, writeSessionsRaw() will refuse to write so the user has time to
// recover the corrupt file manually before it is overwritten.
let lastReadWasCorrupt = false

// DANGEROUS_PROTO_KEYS: keys that could cause prototype pollution if merged
// into a plain object. Stripped unconditionally during read (HIGH-1).
const DANGEROUS_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// Internal raw read. Defensive: returns {} on any failure.
// HIGH-4: distinguishes ENOENT (normal) from SyntaxError (warn, set corrupt flag).
// HIGH-1: strips __proto__/constructor/prototype keys.
// HIGH-5: validates each entry's shape; filters malformed entries.
async function readSessionsRaw(): Promise<SessionMetadataMap> {
  try {
    const raw = await readFile(getMetadataPath(), 'utf-8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      // HIGH-4: corrupt JSON — warn but do NOT overwrite. Set flag so
      // writeSessionsRaw refuses to proceed until a clean read clears it.
      lastReadWasCorrupt = true
      warn(`store: sessions.json is corrupt; returning empty to prevent overwrite; fix manually at ${getMetadataPath()}`)
      return {}
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      lastReadWasCorrupt = false
      return {}
    }
    lastReadWasCorrupt = false

    // HIGH-1: remove dangerous prototype-polluting keys before spreading.
    // HIGH-5: validate each entry's shape and filter non-string tag elements.
    const result: SessionMetadataMap = {}
    let droppedCount = 0
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (DANGEROUS_PROTO_KEYS.has(k)) continue
      if (v === null || typeof v !== 'object' || Array.isArray(v)) {
        droppedCount++
        continue
      }
      const entry = v as Record<string, unknown>
      if (!Array.isArray(entry['tags'])) {
        droppedCount++
        continue
      }
      // Filter tag array to strings only (HIGH-5).
      const cleanTags = (entry['tags'] as unknown[]).filter((t): t is string => typeof t === 'string')
      const taggedAt = typeof entry['taggedAt'] === 'string' ? entry['taggedAt'] : new Date().toISOString()
      const cleaned: SessionMetadata = { tags: cleanTags, taggedAt }
      if (typeof entry['note'] === 'string') cleaned.note = entry['note']
      result[k] = cleaned
    }
    if (droppedCount > 0) {
      warn(`store: dropped ${droppedCount} malformed entries from sessions.json`)
    }
    return result
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      // Normal first-run: no file yet. Not corrupt.
      lastReadWasCorrupt = false
    } else {
      // Any other OS error (EACCES, etc.) — treat as corrupt to be safe.
      lastReadWasCorrupt = true
      warn(`store: sessions.json read error (${code ?? 'unknown'}); returning empty to prevent overwrite`)
    }
    return {}
  }
}

// Public read. Re-exported because tests + parser need it. Safe to call
// concurrently with a write — the worst case is the read sees the
// pre-write state, which is fine.
export async function readSessions(): Promise<SessionMetadataMap> {
  return readSessionsRaw()
}

// Internal raw atomic write. Mirrors src/config.ts:42-48.
// HIGH-4: refuses to write when the preceding read detected corrupt JSON.
// CRITICAL-B: removes any pre-existing symlink at the tmp path before writing.
async function writeSessionsRaw(sessions: SessionMetadataMap): Promise<void> {
  if (lastReadWasCorrupt) {
    // Do not overwrite: the on-disk file is corrupt and the user hasn't had a
    // chance to recover it yet. Throw so callers can surface a non-zero exit
    // code and actionable error message — a silent skip is a silent data loss.
    throw new Error(
      `sessions.json is corrupt and cannot be written. Fix it manually at: ${getMetadataPath()}. ` +
      `Run 'tokentracker tag <id> --list' after fixing to verify.`
    )
  }
  await mkdir(configDir(), { recursive: true })
  const path = getMetadataPath()
  const tmpPath = `${path}.tmp`

  // CRITICAL-B: lstat the tmp path. If it is a symlink, unlink it before
  // writing so we never follow the symlink to an attacker-controlled target.
  try {
    const st = await lstat(tmpPath)
    if (st.isSymbolicLink()) {
      await unlink(tmpPath)
      warn('store: removed symlink at tmp path before write')
    }
  } catch {
    // ENOENT means no tmp file exists yet — that is the normal case. Any
    // other lstat error (EACCES, etc.) is silently ignored; writeFile will
    // surface it if the path is truly unwritable.
  }

  await writeFile(tmpPath, JSON.stringify(sessions, null, 2) + '\n', 'utf-8')
  await rename(tmpPath, path)
}

// In-process mutex: serialize read-modify-write cycles. The mutator
// receives the current map and returns the new map (or mutates in place
// and returns it).
let writeChain: Promise<unknown> = Promise.resolve()
async function withMutation<T>(
  mutator: (sessions: SessionMetadataMap) => { result: T; sessions: SessionMetadataMap },
): Promise<T> {
  const next = writeChain.then(async () => {
    const sessions = await readSessionsRaw()
    const { result, sessions: updated } = mutator(sessions)
    await writeSessionsRaw(updated)
    return result
  })
  // Keep the chain healthy even if this mutation rejects, so subsequent
  // calls still proceed. The caller still receives the rejection via `next`.
  writeChain = next.catch(() => undefined)
  return next
}

export async function getMetadata(sessionId: string): Promise<SessionMetadata | undefined> {
  const sessions = await readSessions()
  return sessions[sessionId]
}

// Add tags to a session (idempotent; deduplicates). Optionally attaches
// a note. Returns the updated tags + note for caller to render.
export async function addTags(
  sessionId: string,
  tags: string[],
  note?: string,
): Promise<{ tags: string[]; note?: string }> {
  return withMutation((sessions) => {
    const existing: SessionMetadata = sessions[sessionId] ?? { tags: [], taggedAt: new Date().toISOString() }
    const merged = new Set<string>(existing.tags)
    for (const t of tags) merged.add(t)
    const sortedTags = [...merged].sort()
    const updated: SessionMetadata = {
      tags: sortedTags,
      taggedAt: new Date().toISOString(),
    }
    if (note !== undefined) {
      updated.note = note
    } else if (existing.note !== undefined) {
      updated.note = existing.note
    }
    sessions[sessionId] = updated
    const result: { tags: string[]; note?: string } = { tags: sortedTags }
    if (updated.note !== undefined) result.note = updated.note
    return { result, sessions }
  })
}

export async function removeTags(
  sessionId: string,
  tags: string[],
): Promise<{ tags: string[]; note?: string }> {
  return withMutation((sessions) => {
    const existing = sessions[sessionId]
    if (!existing) {
      return { result: { tags: [] }, sessions }
    }
    const removeSet = new Set(tags)
    const filtered = existing.tags.filter((t) => !removeSet.has(t))
    const updated: SessionMetadata = {
      tags: filtered,
      taggedAt: new Date().toISOString(),
    }
    if (existing.note !== undefined) updated.note = existing.note
    sessions[sessionId] = updated
    const result: { tags: string[]; note?: string } = { tags: filtered }
    if (updated.note !== undefined) result.note = updated.note
    return { result, sessions }
  })
}

export async function setNote(sessionId: string, note: string): Promise<void> {
  await withMutation((sessions) => {
    const existing: SessionMetadata = sessions[sessionId] ?? { tags: [], taggedAt: new Date().toISOString() }
    sessions[sessionId] = {
      tags: existing.tags,
      note,
      taggedAt: new Date().toISOString(),
    }
    return { result: undefined, sessions }
  })
}
