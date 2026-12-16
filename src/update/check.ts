// The optional update check: the latest sessiontrace version on the npm registry (a plain GET, nothing about the
// user or their sessions is sent). It runs from `serve` (the dashboard asks at most once a day) and from
// `sessiontrace update`, never from hooks or any other command, so agent sessions never wait on it.
// Off with SESSIONTRACE_NO_UPDATE_CHECK=1 or `updates.check: false` in config.json (the Settings tab's toggle).
import { mkdir, readFile, rename, writeFile } from 'fs/promises'
import { join } from 'path'
import { readConfig, saveConfig } from '../config.js'
import { readEnv } from '../env-names.js'
import { cacheDirOrNull } from '../paths.js'
import { compareVersions, currentVersion, isValidVersion } from './version.js'

export const REGISTRY_LATEST_URL = 'https://registry.npmjs.org/sessiontrace/latest'
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 5_000

export type UpdateCheckState = {
  current: string
  /** The newest version the last check found, or null before any check. */
  latest: string | null
  available: boolean
  checkedAt: string | null
  enabled: boolean
  /** Why the automatic check is off: the environment variable (the toggle cannot change it) or the setting. */
  disabledBy: 'env' | 'setting' | null
  /** The last check's failure, when it failed. */
  error: string | null
}

/** never: cached answer only. ifStale: check when on and the last check is a day old. always: an explicit check. */
export type CheckMode = 'never' | 'ifStale' | 'always'

export type UpdateCheckDeps = {
  fetchLatest: () => Promise<string>
  now: () => number
  cacheFile: () => string | null
  readEnabled: () => Promise<{ enabled: boolean; disabledBy: 'env' | 'setting' | null }>
  current: () => string
}

type CacheEntry = { checkedAt: string; latest: string }

export async function fetchLatestFromRegistry(): Promise<string> {
  const res = await fetch(REGISTRY_LATEST_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`the npm registry answered ${res.status}`)
  const body = (await res.json()) as { version?: unknown }
  if (!isValidVersion(body.version)) throw new Error('the npm registry gave no usable version')
  return body.version
}

export function envDisablesCheck(env: Record<string, string | undefined> = process.env): boolean {
  const v = readEnv('NO_UPDATE_CHECK', env)?.trim().toLowerCase()
  return v !== undefined && v !== '' && v !== '0' && v !== 'false'
}

async function readEnabled(): Promise<{ enabled: boolean; disabledBy: 'env' | 'setting' | null }> {
  if (envDisablesCheck()) return { enabled: false, disabledBy: 'env' }
  const config = await readConfig()
  return config.updates?.check === false ? { enabled: false, disabledBy: 'setting' } : { enabled: true, disabledBy: null }
}

export const defaultUpdateCheckDeps: UpdateCheckDeps = {
  fetchLatest: fetchLatestFromRegistry,
  now: () => Date.now(),
  cacheFile: () => {
    const dir = cacheDirOrNull()
    return dir === null ? null : join(dir, 'update-check.json')
  },
  readEnabled,
  current: currentVersion,
}

async function readCache(file: string | null): Promise<CacheEntry | null> {
  if (file === null) return null
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<CacheEntry>
    if (isValidVersion(parsed.latest) && typeof parsed.checkedAt === 'string' && !Number.isNaN(Date.parse(parsed.checkedAt))) {
      return { latest: parsed.latest, checkedAt: parsed.checkedAt }
    }
  } catch {
    // no cache yet, or a broken one: same as never checked
  }
  return null
}

async function writeCache(file: string | null, entry: CacheEntry): Promise<void> {
  if (file === null) return
  try {
    await mkdir(join(file, '..'), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(entry) + '\n')
    await rename(tmp, file)
  } catch {
    // the answer still goes to the caller; the next call just checks again
  }
}

let inFlight: Promise<{ latest: string } | { error: string }> | null = null

/** The update state; checks the registry when `mode` asks for it. Concurrent checks share one request. */
export async function getUpdateState(mode: CheckMode, deps: UpdateCheckDeps = defaultUpdateCheckDeps): Promise<UpdateCheckState> {
  const current = deps.current()
  const { enabled, disabledBy } = await deps.readEnabled()
  const file = deps.cacheFile()
  let cache = await readCache(file)
  let error: string | null = null
  const stale = cache === null || deps.now() - Date.parse(cache.checkedAt) >= CHECK_EVERY_MS
  if (mode === 'always' || (mode === 'ifStale' && enabled && stale)) {
    inFlight ??= deps.fetchLatest().then(
      (latest) => ({ latest }),
      (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
    ).finally(() => { inFlight = null })
    const result = await inFlight
    if ('latest' in result) {
      cache = { latest: result.latest, checkedAt: new Date(deps.now()).toISOString() }
      await writeCache(file, cache)
    } else {
      error = `could not check for updates: ${result.error}`
    }
  }
  const latest = cache?.latest ?? null
  return {
    current,
    latest,
    available: latest !== null && compareVersions(latest, current) > 0,
    checkedAt: cache?.checkedAt ?? null,
    enabled,
    disabledBy,
    error,
  }
}

/** The Settings tab's toggle: `updates.check` in config.json. */
export async function setUpdateCheck(enabled: boolean): Promise<void> {
  const config = await readConfig()
  await saveConfig({ ...config, updates: { ...config.updates, check: enabled } })
}
