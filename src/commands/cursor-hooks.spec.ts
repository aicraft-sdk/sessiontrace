import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  installCursorHooks,
  uninstallCursorHooks,
  cursorHooksStatus,
  cursorHookCommand,
  cursorHooksPath,
  legacyCursorSettingsPath,
  installCursorHooksLocked,
  uninstallCursorHooksLocked,
  CURSOR_HOOK_TIMEOUT_S,
} from './cursor-hooks.js'
import { acquireLock, releaseLock } from '../optimize/settings-writer.js'

const EVENTS = [
  'sessionStart', 'beforeSubmitPrompt', 'afterShellExecution', 'afterMCPExecution', 'afterFileEdit', 'postToolUseFailure',
  'afterAgentResponse', 'subagentStop', 'preCompact', 'stop', 'sessionEnd',
]
const GATED = ['beforeShellExecution', 'beforeMCPExecution', 'beforeReadFile', 'preToolUse', 'subagentStart']
// A Windows-style base command: both paths contain spaces, so both must stay quoted.
const BASE = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Dev User\\tt\\cli.js"'

const roots: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-cursor-hooks-'))
  roots.push(dir)
  return dir
}
const cwdBefore = process.cwd()
const homeBefore = process.env['HOME']
afterEach(() => {
  process.chdir(cwdBefore)
  process.env['HOME'] = homeBefore
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Entry = { command: string }
const hooksOf = (file: Record<string, unknown>) => file['hooks'] as Record<string, Entry[]>

describe('cursorHookCommand', () => {
  it('appends the provider and event to the base command', () => {
    expect(cursorHookCommand(BASE, 'stop')).toBe(`${BASE} hook-handler --provider cursor --event stop`)
  })
})

describe('installCursorHooks', () => {
  it('writes the Cursor hooks.json shape for exactly the observe-only events', () => {
    const file: Record<string, unknown> = {}
    const report = installCursorHooks(file, BASE)
    expect(report.added).toEqual(EVENTS)
    expect(Object.keys(file)).toEqual(['version', 'hooks'])
    expect(file['version']).toBe(1)
    expect(Object.keys(hooksOf(file))).toEqual(EVENTS)
    for (const ev of EVENTS) expect(hooksOf(file)[ev]).toEqual([{ command: cursorHookCommand(BASE, ev), timeout: CURSOR_HOOK_TIMEOUT_S }])
    for (const ev of GATED) expect(hooksOf(file)[ev]).toBeUndefined()
  })

  it('is idempotent', () => {
    const file: Record<string, unknown> = {}
    installCursorHooks(file, BASE)
    const snapshot = JSON.stringify(file)
    const report = installCursorHooks(file, BASE)
    expect(JSON.stringify(file)).toBe(snapshot)
    expect(report.added).toEqual([])
    expect(report.alreadyPresent).toEqual(EVENTS)
  })

  it('preserves other hooks, unknown top-level keys and an existing version', () => {
    const file: Record<string, unknown> = {
      version: 1,
      custom: { keep: true },
      hooks: {
        afterFileEdit: [{ command: './format.sh' }],
        beforeShellExecution: [{ command: './audit.sh' }],
      },
    }
    installCursorHooks(file, BASE)
    expect(file['custom']).toEqual({ keep: true })
    expect(hooksOf(file)['afterFileEdit']).toEqual([{ command: './format.sh' }, { command: cursorHookCommand(BASE, 'afterFileEdit'), timeout: CURSOR_HOOK_TIMEOUT_S }])
    expect(hooksOf(file)['beforeShellExecution']).toEqual([{ command: './audit.sh' }])
  })

  it('rewrites a stale tokentracker command in place instead of adding a duplicate, and caps its timeout', () => {
    const file: Record<string, unknown> = { version: 1, hooks: { stop: [{ command: 'node /old/cli.js tokentracker hook-handler --event stop', timeout: 60 }] } }
    const report = installCursorHooks(file, BASE)
    expect(hooksOf(file)['stop']).toEqual([{ command: cursorHookCommand(BASE, 'stop'), timeout: CURSOR_HOOK_TIMEOUT_S }])
    expect(report.alreadyPresent).toContain('stop')
  })

  it('refuses to overwrite an event value that is not a list', () => {
    const file: Record<string, unknown> = { version: 1, hooks: { stop: { command: 'mine' } } }
    expect(() => installCursorHooks(file, BASE)).toThrow(/stop/)
  })
})

describe('installCursorHooks: cloud set', () => {
  // No sessionStart/sessionEnd: cloud agents never fire them.
  const CLOUD = [
    'beforeSubmitPrompt', 'afterShellExecution', 'postToolUse', 'afterFileEdit', 'postToolUseFailure',
    'afterAgentResponse', 'subagentStop', 'preCompact', 'stop',
  ]

  it('swaps afterMCPExecution for postToolUse limited to MCP tools', () => {
    const file: Record<string, unknown> = {}
    const report = installCursorHooks(file, 'sessiontrace', 'cloud')
    expect(report.added).toEqual(CLOUD)
    expect(Object.keys(hooksOf(file))).toEqual(CLOUD)
    expect(hooksOf(file)['postToolUse']).toEqual([{ command: cursorHookCommand('sessiontrace', 'postToolUse'), timeout: CURSOR_HOOK_TIMEOUT_S, matcher: '^MCP:' }])
  })

  it('switching sets removes only our entries from the other set, never someone else\'s', () => {
    const file: Record<string, unknown> = { version: 1, hooks: { afterMCPExecution: [{ command: './audit.sh' }] } }
    installCursorHooks(file, 'sessiontrace', 'local')
    const toCloud = installCursorHooks(file, 'sessiontrace', 'cloud')
    expect(toCloud.removed).toEqual(['sessionStart', 'afterMCPExecution', 'sessionEnd'])
    expect(hooksOf(file)['afterMCPExecution']).toEqual([{ command: './audit.sh' }])
    const toLocal = installCursorHooks(file, 'sessiontrace', 'local')
    expect(toLocal.removed).toEqual(['postToolUse'])
    expect(hooksOf(file)['postToolUse']).toBeUndefined()
  })

  it('is idempotent and reports the cloud events in status', () => {
    const file: Record<string, unknown> = {}
    installCursorHooks(file, 'sessiontrace', 'cloud')
    const again = installCursorHooks(file, 'sessiontrace', 'cloud')
    expect(again.added).toEqual([])
    expect(again.alreadyPresent).toEqual(CLOUD)
    expect(cursorHooksStatus(file).events).toEqual(CLOUD)
    expect(uninstallCursorHooks(file).removed).toEqual(CLOUD)
  })
})

describe('uninstallCursorHooks / cursorHooksStatus', () => {
  it('removes only tokentracker entries, drops empty lists and the empty hooks object', () => {
    const file: Record<string, unknown> = { version: 1, other: 'x' }
    installCursorHooks(file, BASE)
    expect(cursorHooksStatus(file)).toEqual({ installed: true, events: EVENTS })
    const report = uninstallCursorHooks(file)
    expect(report.removed).toEqual(EVENTS)
    expect(file).toEqual({ version: 1, other: 'x' })
    expect(cursorHooksStatus(file)).toEqual({ installed: false, events: [] })
  })

  it('keeps user entries for the same events', () => {
    const file: Record<string, unknown> = { version: 1, hooks: { stop: [{ command: './notify.sh' }] } }
    installCursorHooks(file, BASE)
    uninstallCursorHooks(file)
    expect(file).toEqual({ version: 1, hooks: { stop: [{ command: './notify.sh' }] } })
  })

  it('is a no-op on a file without our hooks', () => {
    const file: Record<string, unknown> = { version: 1, hooks: { stop: [{ command: './notify.sh' }] } }
    expect(uninstallCursorHooks(file).removed).toEqual([])
    expect(file).toEqual({ version: 1, hooks: { stop: [{ command: './notify.sh' }] } })
  })
})

describe('cursor hook paths', () => {
  it('user scope is ~/.cursor/hooks.json, project scope is ./.cursor/hooks.json', () => {
    const home = makeRoot()
    process.env['HOME'] = home
    expect(cursorHooksPath('user')).toBe(join(home, '.cursor', 'hooks.json'))
    expect(legacyCursorSettingsPath('user')).toBe(join(home, '.cursor', 'settings.json'))
    const proj = makeRoot()
    process.chdir(proj)
    expect(cursorHooksPath('project')).toBe(join(process.cwd(), '.cursor', 'hooks.json'))
    expect(legacyCursorSettingsPath('project')).toBe(join(process.cwd(), '.cursor', 'settings.json'))
  })
})

describe('installCursorHooksLocked / uninstallCursorHooksLocked', () => {
  // What the old (wrong) installer wrote into .cursor/settings.json, next to settings the user owns.
  function legacySettings(): Record<string, unknown> {
    const ours = (ev: string) => ({ matcher: '*', hooks: [{ type: 'command', command: `/n /c.js hook-handler --provider cursor --event ${ev}` }] })
    return {
      'editor.fontSize': 14,
      hooks: {
        SessionStart: [ours('SessionStart')],
        PreToolUse: [ours('PreToolUse'), { matcher: 'Read', hooks: [{ type: 'command', command: './mine.sh' }] }],
        PostToolUse: [ours('PostToolUse')],
        Stop: [ours('Stop')],
      },
    }
  }

  it('creates hooks.json and strips the old tokentracker entries from the legacy settings.json', async () => {
    const dir = join(makeRoot(), '.cursor')
    mkdirSync(dir)
    const hooksPath = join(dir, 'hooks.json')
    const legacyPath = join(dir, 'settings.json')
    writeFileSync(legacyPath, JSON.stringify(legacySettings()))

    const report = await installCursorHooksLocked(hooksPath, BASE, legacyPath)
    expect(report.added).toEqual(EVENTS)
    expect(report.legacyRemoved).toEqual(['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'])
    const written = JSON.parse(readFileSync(hooksPath, 'utf8'))
    expect(written.version).toBe(1)
    expect(Object.keys(written.hooks)).toEqual(EVENTS)
    expect(JSON.parse(readFileSync(legacyPath, 'utf8'))).toEqual({
      'editor.fontSize': 14,
      hooks: { PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: './mine.sh' }] }] },
    })
    expect(existsSync(`${hooksPath}.lock`)).toBe(false)
    expect(existsSync(`${legacyPath}.lock`)).toBe(false)
  })

  it('never creates the legacy settings.json when it is absent', async () => {
    const dir = join(makeRoot(), '.cursor')
    const hooksPath = join(dir, 'hooks.json')
    const legacyPath = join(dir, 'settings.json')
    const report = await installCursorHooksLocked(hooksPath, BASE, legacyPath)
    expect(report.legacyRemoved).toEqual([])
    expect(existsSync(hooksPath)).toBe(true)
    expect(existsSync(legacyPath)).toBe(false)
    await uninstallCursorHooksLocked(hooksPath, legacyPath)
    expect(existsSync(legacyPath)).toBe(false)
  })

  it('leaves a legacy file it cannot parse (JSONC) byte-identical', async () => {
    const dir = join(makeRoot(), '.cursor')
    mkdirSync(dir)
    const legacyPath = join(dir, 'settings.json')
    const jsonc = '{\n  // comment\n  "a": 1,\n}\n'
    writeFileSync(legacyPath, jsonc)
    const report = await installCursorHooksLocked(join(dir, 'hooks.json'), BASE, legacyPath)
    expect(report.legacyRemoved).toEqual([])
    expect(readFileSync(legacyPath, 'utf8')).toBe(jsonc)
  })

  it('uninstall removes our entries from both files and keeps the rest', async () => {
    const dir = join(makeRoot(), '.cursor')
    mkdirSync(dir)
    const hooksPath = join(dir, 'hooks.json')
    const legacyPath = join(dir, 'settings.json')
    writeFileSync(hooksPath, JSON.stringify({ version: 1, hooks: { stop: [{ command: './notify.sh' }] } }))
    await installCursorHooksLocked(hooksPath, BASE)
    writeFileSync(legacyPath, JSON.stringify(legacySettings()))

    const report = await uninstallCursorHooksLocked(hooksPath, legacyPath)
    expect(report.removed).toEqual(EVENTS)
    expect(report.legacyRemoved).toEqual(['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'])
    expect(JSON.parse(readFileSync(hooksPath, 'utf8'))).toEqual({ version: 1, hooks: { stop: [{ command: './notify.sh' }] } })
    expect(JSON.parse(readFileSync(legacyPath, 'utf8'))['editor.fontSize']).toBe(14)
  })

  it('rejects a corrupt hooks.json without rewriting it', async () => {
    const dir = join(makeRoot(), '.cursor')
    mkdirSync(dir)
    const hooksPath = join(dir, 'hooks.json')
    writeFileSync(hooksPath, '{ not json')
    await expect(installCursorHooksLocked(hooksPath, BASE)).rejects.toThrow()
    expect(readFileSync(hooksPath, 'utf8')).toBe('{ not json')
  })

  it('takes the shared settings lock on hooks.json', async () => {
    const dir = join(makeRoot(), '.cursor')
    mkdirSync(dir)
    const hooksPath = join(dir, 'hooks.json')
    const lock = await acquireLock(hooksPath)
    try {
      await expect(installCursorHooksLocked(hooksPath, BASE)).rejects.toThrow(/already running/)
    } finally {
      await releaseLock(lock)
    }
    expect(existsSync(hooksPath)).toBe(false)
  })
})
