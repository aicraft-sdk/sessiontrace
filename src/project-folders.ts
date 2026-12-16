// Whether sessiontrace may look inside the user's project folders. Off by default.
//
// Reading transcripts never needs it: they live in sessiontrace's and the agents' own folders. Two features do look
// into project folders: the Work Log (it checks each session's folder for .git, to fold subfolders and git worktrees
// into their repository) and Craftflow discovery (it checks the Work Log's projects for .craftflow). On macOS, a look
// into Documents, Desktop or Downloads makes the system ask for folder access, and the Mac app, being ad-hoc signed,
// would be asked again after every update. So these checks only run when the user turns them on:
//   env SESSIONTRACE_READ_PROJECT_FOLDERS (1/true on, 0/false off) wins, then `projectFolders.read` in config.json.
// When off, a project is the folder the session ran in, as the transcript records it, and nothing there is opened.
//
// Read synchronously (the project-root probe is synchronous) and cached for a couple of seconds, so a change made
// in Settings takes effect without restarting `serve`.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readEnv } from './env-names.js'
import { HomeUnavailableError, homeConfigDir } from './paths.js'
import { readConfig, saveConfig } from './config.js'

export interface ProjectFoldersSetting {
  enabled: boolean
  /** Who decided: the env variable, the saved setting, or nobody (the default, off). */
  setBy: 'env' | 'setting' | null
}

const TTL_MS = 2000
let cached: { at: number; value: ProjectFoldersSetting } | null = null

function fromEnv(): ProjectFoldersSetting | null {
  const v = readEnv('READ_PROJECT_FOLDERS')?.trim().toLowerCase()
  if (v === undefined || v === '') return null
  return { enabled: v !== '0' && v !== 'false' && v !== 'off', setBy: 'env' }
}

function fromConfigFile(): ProjectFoldersSetting {
  try {
    const raw = JSON.parse(readFileSync(join(homeConfigDir(), 'config.json'), 'utf8')) as unknown
    const section = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['projectFolders'] : undefined
    const read = section && typeof section === 'object' ? (section as Record<string, unknown>)['read'] : undefined
    if (typeof read === 'boolean') return { enabled: read, setBy: 'setting' }
  } catch (err) {
    if (!(err instanceof HomeUnavailableError) && !(err instanceof SyntaxError) && !isFsError(err)) throw err
  }
  return { enabled: false, setBy: null }
}

function isFsError(err: unknown): boolean {
  return typeof (err as NodeJS.ErrnoException)?.code === 'string'
}

export function projectFoldersSetting(now: number = Date.now()): ProjectFoldersSetting {
  if (cached && now - cached.at < TTL_MS) return cached.value
  const value = fromEnv() ?? fromConfigFile()
  cached = { at: now, value }
  return value
}

/** True when the Work Log and Craftflow may look inside project folders. */
export function canReadProjectFolders(): boolean {
  return projectFoldersSetting().enabled
}

/** The Settings toggle: `projectFolders.read` in config.json. */
export async function setReadProjectFolders(enabled: boolean): Promise<ProjectFoldersSetting> {
  const config = await readConfig()
  await saveConfig({ ...config, projectFolders: { ...config.projectFolders, read: enabled } })
  cached = null
  return projectFoldersSetting()
}

/** Specs only: forget the cached value. */
export function resetProjectFoldersCache(): void {
  cached = null
}
