// Settings tab routes: the update check, its toggle and the Update button. Kept out of server.ts (size cap).
//   GET  /api/update/status.json[?check=1|?check=now]  current/latest versions and how this copy updates.
//        check=1 checks the registry when the check is on and a day old; check=now checks anyway (Check Now).
//   POST /api/update/settings {"check": true|false}
//   POST /api/update/install  {"version": "x.y.z"}  npm install -g sessiontrace@x.y.z
//   GET  /api/pricing/status.json                     which model price list is in use (bundled or downloaded)
//   POST /api/pricing/settings {"refresh": true|false}  the opt-in daily price download
//   POST /api/pricing/refresh  {}                        download the price list once now
//   GET  /api/project-folders/status.json             whether the Work Log and Craftflow may look inside project folders
//   POST /api/project-folders/settings {"read": true|false}  turn that on or off (off by default)
// The POST routes change config or run npm, so they take the work log's guard (loopback Host and Origin, no
// cross-site request) and a JSON body, which a cross-site form cannot send without a preflight.
// In the desktop app (`serve --app`) the app owns updates: the status says so and install is refused.
import { projectFoldersSetting, setReadProjectFolders, type ProjectFoldersSetting } from '../project-folders.js'
import type { IncomingMessage, ServerResponse } from 'http'
import { getUpdateState, setUpdateCheck, type CheckMode, type UpdateCheckState } from '../update/check.js'
import { detectInstall, installVersion, type InstallInfo, type InstallResult } from '../update/install.js'
import { compareVersions, isValidVersion } from '../update/version.js'
import { getPricingInfo, loadPricing, refreshPricingNow, setPricingRefresh, type PricingInfo } from '../models.js'
import { rejectReason, sendPrivateJson } from './server-worklog.js'

export type UpdateRouteDeps = {
  state: (mode: CheckMode) => Promise<UpdateCheckState>
  setCheck: (enabled: boolean) => Promise<void>
  install: (app: boolean) => Promise<InstallInfo>
  run: (version: string) => Promise<InstallResult>
  folders?: {
    info: () => ProjectFoldersSetting
    set: (read: boolean) => Promise<ProjectFoldersSetting>
  }
  pricing?: {
    info: () => Promise<PricingInfo>
    setRefresh: (enabled: boolean) => Promise<void>
    refresh: () => Promise<PricingInfo>
  }
}

const defaultPricing: NonNullable<UpdateRouteDeps['pricing']> = {
  info: async () => { await loadPricing(); return getPricingInfo() },
  setRefresh: setPricingRefresh,
  refresh: refreshPricingNow,
}
const defaultFolders: NonNullable<UpdateRouteDeps['folders']> = { info: () => projectFoldersSetting(), set: setReadProjectFolders }
const defaultDeps: UpdateRouteDeps = { state: getUpdateState, setCheck: setUpdateCheck, install: detectInstall, run: installVersion, pricing: defaultPricing, folders: defaultFolders }
const PATHS = new Set(['/api/update/status.json', '/api/update/settings', '/api/update/install', '/api/pricing/status.json', '/api/pricing/settings', '/api/pricing/refresh',
  '/api/project-folders/status.json', '/api/project-folders/settings'])

const MAX_BODY = 4096

function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let raw = ''
    let tooBig = false
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      raw += chunk
      if (raw.length > MAX_BODY) { tooBig = true; raw = '' }
    })
    req.on('end', () => {
      if (tooBig) return resolve(null)
      try {
        const v: unknown = JSON.parse(raw)
        resolve(typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

function isJson(req: IncomingMessage): boolean {
  return /^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))
}

export async function handleUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  app: boolean,
  deps: UpdateRouteDeps = defaultDeps,
): Promise<boolean> {
  const path = url.pathname
  if (!PATHS.has(path)) return false
  const pricing = deps.pricing ?? defaultPricing
  const folders = deps.folders ?? defaultFolders
  try {
    if (path === '/api/project-folders/status.json') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendPrivateJson(res, 405, { error: 'method not allowed' }); return true }
      sendPrivateJson(res, 200, folders.info())
      return true
    }
    if (path === '/api/pricing/status.json') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendPrivateJson(res, 405, { error: 'method not allowed' }); return true }
      sendPrivateJson(res, 200, await pricing.info())
      return true
    }
    if (path === '/api/update/status.json') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendPrivateJson(res, 405, { error: 'method not allowed' }); return true }
      // The app checks for itself; its engine never calls the registry.
      const q = url.searchParams.get('check')
      const mode: CheckMode = app ? 'never' : q === 'now' ? 'always' : q === '1' ? 'ifStale' : 'never'
      const [state, install] = await Promise.all([deps.state(mode), deps.install(app)])
      sendPrivateJson(res, 200, { ...state, app, install })
      return true
    }
    if (req.method !== 'POST') { sendPrivateJson(res, 405, { error: 'method not allowed' }); return true }
    const refused = rejectReason(req)
    if (refused) { sendPrivateJson(res, refused.status, { error: refused.error }); return true }
    if (!isJson(req)) { sendPrivateJson(res, 415, { error: 'send JSON (content-type: application/json)' }); return true }
    const body = await readJson(req)
    if (body === null) { sendPrivateJson(res, 400, { error: 'invalid JSON body' }); return true }

    if (path === '/api/project-folders/settings') {
      if (typeof body['read'] !== 'boolean') { sendPrivateJson(res, 400, { error: 'read must be true or false' }); return true }
      sendPrivateJson(res, 200, await folders.set(body['read']))
      return true
    }
    if (path === '/api/pricing/settings') {
      if (typeof body['refresh'] !== 'boolean') { sendPrivateJson(res, 400, { error: 'refresh must be true or false' }); return true }
      await pricing.setRefresh(body['refresh'])
      sendPrivateJson(res, 200, await pricing.info())
      return true
    }
    if (path === '/api/pricing/refresh') {
      try {
        sendPrivateJson(res, 200, await pricing.refresh())
      } catch (err) {
        sendPrivateJson(res, 502, { error: `could not download the price list (${err instanceof Error ? err.message : String(err)}); the bundled prices stay in use` })
      }
      return true
    }
    if (path === '/api/update/settings') {
      if (typeof body['check'] !== 'boolean') { sendPrivateJson(res, 400, { error: 'check must be true or false' }); return true }
      await deps.setCheck(body['check'])
      sendPrivateJson(res, 200, await deps.state('never'))
      return true
    }

    // /api/update/install
    if (app) { sendPrivateJson(res, 409, { error: 'the Mac app updates itself: use Check for Updates in its menu' }); return true }
    const version = body['version']
    if (!isValidVersion(version)) { sendPrivateJson(res, 400, { error: 'version must look like 1.2.3' }); return true }
    const state = await deps.state('never')
    if (state.latest !== version || compareVersions(version, state.current) <= 0) {
      sendPrivateJson(res, 409, { error: `${version} is not the newer version the last check found` })
      return true
    }
    const install = await deps.install(false)
    if (!install.canUpdate) { sendPrivateJson(res, 409, { error: 'this copy cannot update itself', command: install.command }); return true }
    const result = await deps.run(version)
    sendPrivateJson(res, result.ok ? 200 : 500, { ...result, version, restart: result.ok })
    return true
  } catch (err) {
    sendPrivateJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
    return true
  }
}
