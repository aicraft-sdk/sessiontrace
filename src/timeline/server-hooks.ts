// Hook-management endpoint handlers extracted from server.ts to keep
// that file under the 500-LOC cap.
import type { IncomingMessage, ServerResponse } from 'http'
import { mkdir } from 'fs/promises'
import { dirname } from 'path'
import {
  installHooksForProvider,
  uninstallHooksForProvider,
  getHooksStatus,
  claudeHookProvider,
  cursorHookProvider,
} from '../commands/init-hooks.js'
import {
  installCursorHooksLocked,
  uninstallCursorHooksLocked,
  legacyCursorSettingsPath,
  defaultCursorBaseCommand,
} from '../commands/cursor-hooks.js'
// REM-FIX round 4, CRITICAL: handleHooksInstall/handleHooksUninstall below
// used to read -> mutate -> write settings.json via
// claudeHookProvider/cursorHookProvider.writeSettings with no locking,
// exactly the bug commands/init-hooks.ts had before round 3 fixed it there.
// This module can't reuse init-hooks.ts's installHooksLocked/
// uninstallHooksLocked wrappers directly — those are hardcoded to the
// single-provider Claude path/command shape (settingsPath() +
// installHooks()/uninstallHooks()), while this module must serve both
// claude and cursor providers, each with their own settings path and
// command shape (installHooksForProvider/uninstallHooksForProvider +
// prov.resolveSettingsPath/readSettings/writeSettings). So instead we take
// the same shared acquireLock/releaseLock primitive directly, keyed on the
// resolved settings path — the identical lock installHooksLocked and
// writeSettingsPatch already use — so an HTTP-triggered install/uninstall
// can never race a concurrent `optimize --apply-settings` or a locked CLI
// `init-hooks` run.
import { acquireLock, releaseLock } from '../optimize/settings-writer.js'

type SendJson = (res: ServerResponse, status: number, body: unknown) => void

function parseBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => { raw += chunk })
    req.on('end', () => {
      try { resolve(raw.trim() ? JSON.parse(raw) : {}) }
      catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

function isValidProvider(v: unknown): v is 'claude' | 'cursor' {
  return v === 'claude' || v === 'cursor'
}
function isValidScope(v: unknown): v is 'user' | 'project' {
  return v === 'user' || v === 'project'
}

/**
 * GET /api/hooks/status?provider=claude|cursor&scope=user|project
 * Returns installed status, event list, and settings file path.
 */
export async function handleHooksStatus(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sendJson: SendJson,
): Promise<void> {
  const provider = url.searchParams.get('provider') ?? 'claude'
  const scope = url.searchParams.get('scope') ?? 'user'
  if (!isValidProvider(provider)) { sendJson(res, 400, { ok: false, error: 'provider must be claude or cursor' }); return }
  if (!isValidScope(scope)) { sendJson(res, 400, { ok: false, error: 'scope must be user or project' }); return }

  const prov = provider === 'claude' ? claudeHookProvider : cursorHookProvider
  const settingsFilePath = prov.resolveSettingsPath(scope)
  let settings: Record<string, unknown> = {}
  try {
    settings = (await prov.readSettings(settingsFilePath)) as Record<string, unknown>
  } catch {
    // File missing or unreadable → treat as not installed
  }
  const status = getHooksStatus(provider, scope, settings)
  sendJson(res, 200, { provider, scope, ...status })
}

/**
 * POST /api/hooks/install
 * Body: { provider: 'claude'|'cursor', scope: 'user'|'project' }
 * Header: X-Sessiontrace-Confirm: 1  (required; X-Tokentracker-Confirm, the old name, is accepted too)
 */
export async function handleHooksInstall(
  req: IncomingMessage,
  res: ServerResponse,
  sendJson: SendJson,
): Promise<void> {
  const confirm = req.headers['x-sessiontrace-confirm'] ?? req.headers['x-tokentracker-confirm']
  if (confirm !== '1') { sendJson(res, 403, { ok: false, error: 'Missing confirmation header' }); return }

  let body: Record<string, unknown> = {}
  try { body = (await parseBody(req)) as Record<string, unknown> }
  catch { sendJson(res, 400, { ok: false, error: 'Invalid JSON body' }); return }

  const provider = body['provider']
  const scope = body['scope']
  if (!isValidProvider(provider)) { sendJson(res, 400, { ok: false, error: 'provider must be claude or cursor' }); return }
  if (!isValidScope(scope)) { sendJson(res, 400, { ok: false, error: 'scope must be user or project' }); return }

  const prov = provider === 'claude' ? claudeHookProvider : cursorHookProvider
  const settingsFilePath = prov.resolveSettingsPath(scope)

  if (provider === 'cursor') {
    // Same locked read-modify-write as `init-hooks --provider cursor`, including the legacy settings.json cleanup.
    try {
      await installCursorHooksLocked(settingsFilePath, defaultCursorBaseCommand(), legacyCursorSettingsPath(scope))
      sendJson(res, 200, { ok: true, settingsPath: settingsFilePath })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: (err as Error).message })
    }
    return
  }
  const baseCmd = `${process.execPath} ${process.argv[1]}`

  // Must exist before the lock directory can be created alongside it.
  await mkdir(dirname(settingsFilePath), { recursive: true })
  let lockPath: string
  try {
    lockPath = await acquireLock(settingsFilePath)
  } catch (err) {
    sendJson(res, 500, { ok: false, error: (err as Error).message })
    return
  }
  try {
    let settings: Record<string, unknown> = {}
    try {
      settings = (await prov.readSettings(settingsFilePath)) as Record<string, unknown>
    } catch {
      settings = {}
    }
    installHooksForProvider(provider, settings, baseCmd)
    await prov.writeSettings(settingsFilePath, settings)
    sendJson(res, 200, { ok: true, settingsPath: settingsFilePath })
  } catch (err) {
    sendJson(res, 500, { ok: false, error: (err as Error).message })
  } finally {
    await releaseLock(lockPath)
  }
}

/**
 * POST /api/hooks/uninstall
 * Body: { provider: 'claude'|'cursor', scope: 'user'|'project' }
 * Header: X-Sessiontrace-Confirm: 1  (required; X-Tokentracker-Confirm, the old name, is accepted too)
 */
export async function handleHooksUninstall(
  req: IncomingMessage,
  res: ServerResponse,
  sendJson: SendJson,
): Promise<void> {
  const confirm = req.headers['x-sessiontrace-confirm'] ?? req.headers['x-tokentracker-confirm']
  if (confirm !== '1') { sendJson(res, 403, { ok: false, error: 'Missing confirmation header' }); return }

  let body: Record<string, unknown> = {}
  try { body = (await parseBody(req)) as Record<string, unknown> }
  catch { sendJson(res, 400, { ok: false, error: 'Invalid JSON body' }); return }

  const provider = body['provider']
  const scope = body['scope']
  if (!isValidProvider(provider)) { sendJson(res, 400, { ok: false, error: 'provider must be claude or cursor' }); return }
  if (!isValidScope(scope)) { sendJson(res, 400, { ok: false, error: 'scope must be user or project' }); return }

  const prov = provider === 'claude' ? claudeHookProvider : cursorHookProvider
  const settingsFilePath = prov.resolveSettingsPath(scope)

  if (provider === 'cursor') {
    try {
      await uninstallCursorHooksLocked(settingsFilePath, legacyCursorSettingsPath(scope))
      sendJson(res, 200, { ok: true })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: (err as Error).message })
    }
    return
  }

  // Must exist before the lock directory can be created alongside it.
  await mkdir(dirname(settingsFilePath), { recursive: true })
  let lockPath: string
  try {
    lockPath = await acquireLock(settingsFilePath)
  } catch (err) {
    sendJson(res, 500, { ok: false, error: (err as Error).message })
    return
  }
  try {
    let settings: Record<string, unknown> = {}
    try {
      settings = (await prov.readSettings(settingsFilePath)) as Record<string, unknown>
    } catch {
      settings = {}
    }
    uninstallHooksForProvider(provider, settings)
    await prov.writeSettings(settingsFilePath, settings)
    sendJson(res, 200, { ok: true })
  } catch (err) {
    sendJson(res, 500, { ok: false, error: (err as Error).message })
  } finally {
    await releaseLock(lockPath)
  }
}
