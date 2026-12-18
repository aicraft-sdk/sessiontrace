import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configDirOrNull } from './paths.js'

// Sessions that ran in a cloud VM (Claude Code on the web) and were brought to this machine with
// `sessiontrace import`. The transcript is copied into the normal Claude projects folder, so the scanner, search,
// compare and cost all work on it unchanged; this registry only remembers which sessions came from the cloud.

export const CLOUD_ORIGIN = 'claude-web' as const
export type CloudOrigin = typeof CLOUD_ORIGIN

export const BUNDLE_PREFIX = `${CLOUD_ORIGIN}__`
export const EXPORT_DIR_NAME = 'sessiontrace-export'

export type CloudSessionEntry = { origin: CloudOrigin; importedAt: string; exportedAt?: string }
export type CloudRegistry = Record<string, CloudSessionEntry>

/** `claude-web__<project>__<session-id>.jsonl`. Project dirs and session ids never contain a double underscore. */
export function bundleFileName(projectDir: string, sessionId: string): string {
  return `${BUNDLE_PREFIX}${projectDir}__${sessionId}.jsonl`
}

export function parseBundleFileName(name: string): { projectDir: string; sessionId: string } | null {
  const m = /^claude-web__(.+)__([A-Za-z0-9-]{8,64})\.jsonl$/.exec(name)
  if (!m || m[1]!.includes('/') || m[1]!.includes('\\') || m[1] === '..' ) return null
  return { projectDir: m[1]!, sessionId: m[2]! }
}

export function registryPath(): string | null {
  const dir = configDirOrNull()
  return dir ? join(dir, 'cloud-sessions.json') : null
}

let cached: { path: string; mtimeMs: number; size: number; data: CloudRegistry } | null = null

export function readCloudRegistry(): CloudRegistry {
  const path = registryPath()
  if (!path) return {}
  try {
    const st = statSync(path)
    if (cached && cached.path === path && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.data
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const data: CloudRegistry = {}
    if (raw && typeof raw === 'object') {
      for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
        if (v && typeof v === 'object' && (v as { origin?: unknown }).origin === CLOUD_ORIGIN) data[id] = v as CloudSessionEntry
      }
    }
    cached = { path, mtimeMs: st.mtimeMs, size: st.size, data }
    return data
  } catch {
    return {}
  }
}

export function recordCloudSession(sessionId: string, entry: CloudSessionEntry): boolean {
  const path = registryPath()
  if (!path) return false
  const reg = { ...readCloudRegistry() }
  reg[sessionId] = entry
  const dir = join(path, '..')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n')
  renameSync(tmp, path)
  cached = null
  return true
}
