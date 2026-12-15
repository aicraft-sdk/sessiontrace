// REM-FIX round 4, CRITICAL: server-hooks.ts's handleHooksInstall/
// handleHooksUninstall used to read-mutate-write settings.json (via
// claudeHookProvider/cursorHookProvider.writeSettings) with no locking at
// all, even though optimize/settings-writer.ts's writeSettingsPatch does the
// identical read-merge-write against the same path under a real
// cross-process lock (and commands/init-hooks.ts's own CLI writer was fixed
// to share that lock in round 3). This meant an HTTP-triggered install could
// silently race — and silently lose changes to, or silently clobber —
// `optimize --apply-settings` (or a `tokentracker init-hooks` run) touching
// the same settings.json.
//
// This mirrors the cross-writer race test pattern from
// commands/init-hooks.spec.ts's `installHooksLocked` describe block: race
// the HTTP handler against `writeSettingsPatch` on the same settings.json
// and assert neither writer's changes are silently dropped.
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { IncomingMessage, ServerResponse } from 'http'
import { Readable } from 'stream'

import { handleHooksInstall, handleHooksUninstall, handleHooksStatus } from './server-hooks.js'
import { writeSettingsPatch } from '../optimize/settings-writer.js'
import { installHooks } from '../commands/init-hooks.js'
import { CURSOR_HOOK_EVENTS } from './normalize-cursor.js'

const roots: string[] = []
const cwdBefore = process.cwd()

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tokentracker-server-hooks-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  process.chdir(cwdBefore)
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// handleHooksInstall/handleHooksUninstall resolve settings paths via
// claudeHookProvider, which for scope:'project' joins off process.cwd() —
// chdir into a fresh temp root is the least invasive way to point the real
// handler at a controlled settings.json (mirrors the process.chdir +
// try/finally-restore pattern already used in
// packages/harness-audit/src/cli.spec.ts).
function fakeRequest(body: unknown): IncomingMessage {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  ;(req as unknown as { headers: Record<string, string> }).headers = { 'x-tokentracker-confirm': '1' }
  return req as unknown as IncomingMessage
}

type Captured = { status: number; body: unknown }

function makeSendJson(): {
  sendJson: (res: ServerResponse, status: number, body: unknown) => void
  calls: Captured[]
} {
  const calls: Captured[] = []
  const sendJson = (_res: ServerResponse, status: number, body: unknown): void => {
    calls.push({ status, body })
  }
  return { sendJson, calls }
}

describe('handleHooksInstall / handleHooksUninstall locking (REM-FIX round 4)', () => {
  it('handleHooksInstall persists hooks to disk (project scope) — baseline', async () => {
    const root = makeRoot()
    process.chdir(root)
    mkdirSync(join(root, '.claude'), { recursive: true })
    const settingsPath = join(root, '.claude', 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ otherTopLevel: 'preserved' }))

    const { sendJson, calls } = makeSendJson()
    await handleHooksInstall(fakeRequest({ provider: 'claude', scope: 'project' }), {} as ServerResponse, sendJson)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.status).toBe(200)
    const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(written.otherTopLevel).toBe('preserved')
    expect(written.hooks.PreToolUse[0].hooks[0].command).toContain('hook-handler --event PreToolUse')
  })

  it('REM-FIX round 4, CRITICAL: handleHooksInstall races against writeSettingsPatch on the same settings.json — neither writer is silently dropped', async () => {
    const root = makeRoot()
    process.chdir(root)
    mkdirSync(join(root, '.claude'), { recursive: true })
    const settingsPath = join(root, '.claude', 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))

    const { sendJson, calls } = makeSendJson()
    const settled = await Promise.allSettled([
      handleHooksInstall(fakeRequest({ provider: 'claude', scope: 'project' }), {} as ServerResponse, sendJson),
      writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath),
    ])

    // handleHooksInstall never rejects its own promise — a lock loss must
    // surface as a 500 via sendJson, matching this handler's existing
    // catch-and-500 contract for every other failure mode.
    expect(settled[0]!.status).toBe('fulfilled')

    const httpFailed = calls[0]!.status === 500
    const patchFailed = settled[1]!.status === 'rejected'
    // With a real cross-process lock in place, exactly one of the two
    // concurrent writers to the same settings.json must lose the lock race
    // and fail closed — never both succeeding (silent clobber) and never
    // both failing (the mutex only ever has one loser at a time).
    expect((httpFailed ? 1 : 0) + (patchFailed ? 1 : 0)).toBe(1)
    if (httpFailed) {
      expect((calls[0]!.body as { error: string }).error).toMatch(/already running/i)
    } else {
      const reason = (settled[1] as PromiseRejectedResult).reason as Error
      expect(reason.message).toMatch(/already running/i)
    }

    // Whichever side lost, retry it — proving the work is only serialized,
    // never permanently lost.
    if (httpFailed) {
      const retry = makeSendJson()
      await handleHooksInstall(fakeRequest({ provider: 'claude', scope: 'project' }), {} as ServerResponse, retry.sendJson)
      expect(retry.calls[0]!.status).toBe(200)
    } else {
      await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)
    }

    const final = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(final.skillOverrides).toEqual({ a: 'off' })
    expect(final.hooks.PreToolUse[0].hooks[0].command).toContain('hook-handler --event PreToolUse')
  })

  it('handleHooksUninstall persists removal to disk (project scope) — baseline', async () => {
    const root = makeRoot()
    process.chdir(root)
    mkdirSync(join(root, '.claude'), { recursive: true })
    const settingsPath = join(root, '.claude', 'settings.json')
    const settings: Record<string, unknown> = {}
    installHooks(settings)
    writeFileSync(settingsPath, JSON.stringify(settings))

    const { sendJson, calls } = makeSendJson()
    await handleHooksUninstall(fakeRequest({ provider: 'claude', scope: 'project' }), {} as ServerResponse, sendJson)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.status).toBe(200)
    const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(written.hooks).toBeUndefined()
  })

  it('REM-FIX round 4, CRITICAL: handleHooksUninstall races against writeSettingsPatch on the same settings.json — neither writer is silently dropped', async () => {
    const root = makeRoot()
    process.chdir(root)
    mkdirSync(join(root, '.claude'), { recursive: true })
    const settingsPath = join(root, '.claude', 'settings.json')
    const settings: Record<string, unknown> = { existing: true }
    installHooks(settings)
    writeFileSync(settingsPath, JSON.stringify(settings))

    const { sendJson, calls } = makeSendJson()
    const settled = await Promise.allSettled([
      handleHooksUninstall(fakeRequest({ provider: 'claude', scope: 'project' }), {} as ServerResponse, sendJson),
      writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath),
    ])

    expect(settled[0]!.status).toBe('fulfilled')
    const httpFailed = calls[0]!.status === 500
    const patchFailed = settled[1]!.status === 'rejected'
    expect((httpFailed ? 1 : 0) + (patchFailed ? 1 : 0)).toBe(1)

    if (httpFailed) {
      const retry = makeSendJson()
      await handleHooksUninstall(fakeRequest({ provider: 'claude', scope: 'project' }), {} as ServerResponse, retry.sendJson)
      expect(retry.calls[0]!.status).toBe(200)
    } else {
      await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)
    }

    const final = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(final.skillOverrides).toEqual({ a: 'off' })
    expect(final.hooks).toBeUndefined()
  })
})

// The Setup page's Cursor card goes through these endpoints with provider=cursor. They must use Cursor's real
// hooks file (.cursor/hooks.json, {"version":1,"hooks":{"<event>":[{"command"}]}}), not .cursor/settings.json.
describe('provider=cursor endpoints use .cursor/hooks.json', () => {
  const CURSOR_EVENTS = [...CURSOR_HOOK_EVENTS] as string[]

  async function status(): Promise<Record<string, unknown>> {
    const { sendJson, calls } = makeSendJson()
    const url = new URL('http://x/api/hooks/status?provider=cursor&scope=project')
    await handleHooksStatus({} as IncomingMessage, {} as ServerResponse, url, sendJson)
    expect(calls[0]!.status).toBe(200)
    return calls[0]!.body as Record<string, unknown>
  }

  it('install writes Cursor-format hooks.json, status reports it, uninstall removes it, legacy settings.json is cleaned', async () => {
    const root = makeRoot()
    process.chdir(root)
    mkdirSync(join(root, '.cursor'), { recursive: true })
    const hooksPath = join(process.cwd(), '.cursor', 'hooks.json')
    const legacyPath = join(process.cwd(), '.cursor', 'settings.json')
    writeFileSync(legacyPath, JSON.stringify({
      keep: 1,
      hooks: { Stop: [{ matcher: '*', hooks: [{ type: 'command', command: '/n /c.js hook-handler --provider cursor --event Stop' }] }] },
    }))

    expect(await status()).toMatchObject({ installed: false, settingsPath: hooksPath })

    const install = makeSendJson()
    await handleHooksInstall(fakeRequest({ provider: 'cursor', scope: 'project' }), {} as ServerResponse, install.sendJson)
    expect(install.calls[0]).toMatchObject({ status: 200, body: { ok: true, settingsPath: hooksPath } })
    const written = JSON.parse(readFileSync(hooksPath, 'utf8'))
    expect(written.version).toBe(1)
    expect(Object.keys(written.hooks)).toEqual(CURSOR_EVENTS)
    expect(written.hooks.stop).toEqual([{ command: expect.stringMatching(/" hook-handler --provider cursor --event stop$/), timeout: 5 }])
    expect(JSON.parse(readFileSync(legacyPath, 'utf8'))).toEqual({ keep: 1 })

    expect(await status()).toMatchObject({ installed: true, events: CURSOR_EVENTS, settingsPath: hooksPath })

    const uninstall = makeSendJson()
    await handleHooksUninstall(fakeRequest({ provider: 'cursor', scope: 'project' }), {} as ServerResponse, uninstall.sendJson)
    expect(uninstall.calls[0]!.status).toBe(200)
    expect(JSON.parse(readFileSync(hooksPath, 'utf8'))).toEqual({ version: 1 })
    expect(await status()).toMatchObject({ installed: false })
  })
})
