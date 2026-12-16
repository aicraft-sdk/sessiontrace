import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { installHooks, uninstallHooks, installHooksLocked, uninstallHooksLocked, installHooksForProvider } from './init-hooks.js'
import { CLAUDE_HOOK_EVENTS } from './claude-hook-events.js'
import { writeSettingsPatch } from '../optimize/settings-writer.js'

const roots: string[] = []

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tokentracker-init-hooks-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('installHooks', () => {
  it('adds one hook entry per event on a clean settings object', () => {
    const settings: Record<string, unknown> = {}
    const report = installHooks(settings)
    expect(report.added.sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort())
    expect(report.migrated).toEqual([])
    expect(report.alreadyPresent).toEqual([])
    expect(settings.hooks).toBeDefined()
    const hooks = settings.hooks as Record<string, unknown>
    for (const event of CLAUDE_HOOK_EVENTS) {
      const groups = hooks[event] as Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>
      expect(groups).toHaveLength(1)
      expect(groups[0]!.matcher).toBe('*')
      expect(groups[0]!.hooks[0]!.type).toBe('command')
      expect(groups[0]!.hooks[0]!.command).toBe(`sessiontrace hook-handler --event ${event}`)
    }
  })

  it('is idempotent: running twice produces the same settings', () => {
    const a: Record<string, unknown> = {}
    installHooks(a)
    const snapshot = JSON.stringify(a)
    const report = installHooks(a)
    expect(JSON.stringify(a)).toBe(snapshot)
    expect(report.added).toEqual([])
    expect(report.alreadyPresent.sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort())
  })

  it('preserves unrelated user hooks', () => {
    const settings: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [{ type: 'command', command: '/path/to/user-script.sh' }],
          },
        ],
        SomeOtherEvent: [{ matcher: '*', hooks: [{ type: 'command', command: 'other' }] }],
      },
      otherTopLevel: 'preserved',
    }
    installHooks(settings)
    const hooks = settings.hooks as Record<string, unknown>
    const pre = hooks['PreToolUse'] as Array<{ matcher: string; hooks: Array<{ command: string }> }>
    // The user's existing /path/to/user-script.sh entry must still be present.
    const userHookPresent = pre.some(g => g.hooks.some(h => h.command === '/path/to/user-script.sh'))
    expect(userHookPresent).toBe(true)
    // And our entry must also be present.
    const ourHookPresent = pre.some(g => g.hooks.some(h => h.command.includes('sessiontrace hook-handler')))
    expect(ourHookPresent).toBe(true)
    // Unrelated event preserved.
    expect(hooks['SomeOtherEvent']).toBeDefined()
    expect(settings['otherTopLevel']).toBe('preserved')
  })

  it('migrates an existing context-timeline.py command to sessiontrace', () => {
    const settings: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/context-timeline.py" --event PreToolUse' }],
          },
        ],
      },
    }
    const report = installHooks(settings)
    expect(report.migrated).toContain('PreToolUse')
    const hooks = settings.hooks as Record<string, unknown>
    const groups = hooks['PreToolUse'] as Array<{ hooks: Array<{ command: string }> }>
    expect(groups[0]!.hooks[0]!.command).toBe('sessiontrace hook-handler --event PreToolUse')
  })

  it('does NOT migrate context-timeline.py when --no-migrate equivalent is passed', () => {
    const settings: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          { matcher: '*', hooks: [{ type: 'command', command: 'python3 .../context-timeline.py --event PreToolUse' }] },
        ],
      },
    }
    const report = installHooks(settings, 'sessiontrace', { migrateContextTimelinePy: false })
    // Should ADD a new sessiontrace entry alongside the user's .py entry, not migrate.
    expect(report.added).toContain('PreToolUse')
    expect(report.migrated).toEqual([])
    const hooks = settings.hooks as Record<string, unknown>
    const groups = hooks['PreToolUse'] as Array<{ hooks: Array<{ command: string }> }>
    const commands = groups.flatMap(g => g.hooks.map(h => h.command))
    expect(commands.some(c => c.includes('context-timeline.py'))).toBe(true)
    expect(commands.some(c => c.includes('sessiontrace hook-handler'))).toBe(true)
  })

  it('honors a custom baseCommand (e.g. fully-qualified path)', () => {
    const settings: Record<string, unknown> = {}
    installHooks(settings, '/usr/local/bin/sessiontrace')
    const hooks = settings.hooks as Record<string, unknown>
    const groups = hooks['PreToolUse'] as Array<{ hooks: Array<{ command: string }> }>
    expect(groups[0]!.hooks[0]!.command).toBe('/usr/local/bin/sessiontrace hook-handler --event PreToolUse')
  })
})

describe('async hooks', () => {
  type Hook = { type: string; command: string; async?: boolean }
  const ours = (settings: Record<string, unknown>, event: string): Hook =>
    ((settings.hooks as Record<string, Array<{ hooks: Hook[] }>>)[event]![0]!.hooks[0])!

  it('installs every event, with async on all but the end-of-turn events', () => {
    for (const install of [(s: Record<string, unknown>) => installHooks(s), (s: Record<string, unknown>) => installHooksForProvider('claude', s, 'sessiontrace')]) {
      const settings: Record<string, unknown> = {}
      install(settings)
      for (const event of ['SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact', 'Notification', 'StopFailure', 'SessionEnd']) {
        expect(CLAUDE_HOOK_EVENTS as readonly string[]).toContain(event)
      }
      for (const event of CLAUDE_HOOK_EVENTS) {
        const sync = event === 'Stop' || event === 'StopFailure' || event === 'SessionEnd'
        expect(ours(settings, event).async, event).toBe(sync ? undefined : true)
      }
    }
  })

  it('a reinstall turns async on for entries written before it, and off for the end-of-turn events', () => {
    const settings: Record<string, unknown> = {
      hooks: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'sessiontrace hook-handler --event PreToolUse' }] }],
        Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'sessiontrace hook-handler --event Stop', async: true }] }],
      },
    }
    const report = installHooks(settings)
    expect(report.alreadyPresent).toEqual(expect.arrayContaining(['PreToolUse', 'Stop']))
    expect(ours(settings, 'PreToolUse').async).toBe(true)
    expect(ours(settings, 'Stop').async).toBeUndefined()
  })
})

describe('uninstallHooks', () => {
  it('removes every sessiontrace entry on a tokentracker-only install', () => {
    const settings: Record<string, unknown> = {}
    installHooks(settings)
    const beforeUninstall = JSON.parse(JSON.stringify(settings))
    const report = uninstallHooks(settings)
    expect(report.removed.sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort())
    expect(settings.hooks).toBeUndefined()
    // Sanity: install→uninstall returns to {} (the original input).
    expect(beforeUninstall).not.toEqual({})
    expect(settings).toEqual({})
  })

  it('preserves the user_s unrelated hooks; only removes ours', () => {
    const settings: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          { matcher: 'Read', hooks: [{ type: 'command', command: '/path/to/user-script.sh' }] },
        ],
      },
    }
    installHooks(settings)
    uninstallHooks(settings)
    const hooks = settings.hooks as Record<string, unknown>
    const pre = hooks['PreToolUse'] as Array<{ matcher: string; hooks: Array<{ command: string }> }>
    expect(pre).toHaveLength(1)
    expect(pre[0]!.hooks[0]!.command).toBe('/path/to/user-script.sh')
  })

  it('round-trips byte-stable for a clean fixture (install + uninstall = original)', () => {
    const original: Record<string, unknown> = {
      hooks: {
        SomeOtherEvent: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo hi' }] }],
      },
      otherKey: 'preserved',
    }
    const before = JSON.stringify(original)
    installHooks(original)
    uninstallHooks(original)
    expect(JSON.stringify(original)).toBe(before)
  })

  it('reports removed:[] when settings has no sessiontrace hooks', () => {
    const settings: Record<string, unknown> = {
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'other' }] }] },
    }
    const report = uninstallHooks(settings)
    expect(report.removed).toEqual([])
  })

  it('handles settings with no hooks key at all', () => {
    const settings: Record<string, unknown> = {}
    const report = uninstallHooks(settings)
    expect(report.removed).toEqual([])
    expect(settings).toEqual({})
  })
})

// ============================================================================
// installHooksLocked / uninstallHooksLocked — REM-FIX round 3, CRITICAL
//
// commands/init-hooks.ts used to read-mutate-write settings.json with no
// locking, even though optimize/settings-writer.ts's writeSettingsPatch does
// the identical read-merge-write against the same path under a real
// cross-process lock. The two writers could silently race and overwrite
// each other. installHooksLocked/uninstallHooksLocked now share that same
// lock (via acquireLock/releaseLock exported from settings-writer.ts, keyed
// on the same settings path). This co-locates both writers against one temp
// settings.json — mirroring settings-writer.spec.ts's existing
// writeSettingsPatch-vs-writeSettingsPatch overlap test — and asserts
// neither writer's changes are silently dropped when they race.
// ============================================================================

describe('installHooksLocked', () => {
  it('behaves like installHooks but persists to disk under the shared lock', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ otherTopLevel: 'preserved' }))

    const report = await installHooksLocked(settingsPath, 'sessiontrace')

    expect(report.added.sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort())
    const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(written.otherTopLevel).toBe('preserved')
    expect(written.hooks.PreToolUse[0].hooks[0].command).toBe('sessiontrace hook-handler --event PreToolUse')
  })

  it('REM-FIX CRITICAL: races against writeSettingsPatch on the same settings.json — neither writer is silently dropped', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ existing: true }))

    const settled = await Promise.allSettled([
      installHooksLocked(settingsPath, 'sessiontrace'),
      writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath),
    ])

    const fulfilled = settled.filter((r) => r.status === 'fulfilled')
    const rejected = settled.filter((r) => r.status === 'rejected')
    // Exactly one wins the lock race; the loser fails closed instead of
    // silently discarding its own or the other side's write.
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(Error)
    expect(((rejected[0] as PromiseRejectedResult).reason as Error).message).toMatch(/already running/i)

    // The lock is released once the winner completes, so retrying whichever
    // side lost proves its work is only serialized, never permanently lost.
    const installWon = settled[0].status === 'fulfilled'
    if (installWon) {
      await writeSettingsPatch({ skillOverrides: { a: 'off' } }, settingsPath)
    } else {
      await installHooksLocked(settingsPath, 'sessiontrace')
    }

    const final = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(final.skillOverrides).toEqual({ a: 'off' })
    expect(final.hooks.PreToolUse[0].hooks[0].command).toBe('sessiontrace hook-handler --event PreToolUse')
  })
})

describe('uninstallHooksLocked', () => {
  it('behaves like uninstallHooks but persists to disk under the shared lock', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    const settings: Record<string, unknown> = {}
    installHooks(settings)
    writeFileSync(settingsPath, JSON.stringify(settings))

    const report = await uninstallHooksLocked(settingsPath)

    expect(report.removed.sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort())
    const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(written.hooks).toBeUndefined()
  })
})

// The CLI's default base command is `<node> <abs path to cli.js>`, e.g. `/usr/bin/node
// /opt/dist/packages/sessiontrace/cli.js`, which never contains the literal "sessiontrace hook-handler".
// Ownership must still be recognised, or uninstall is a no-op and every re-install duplicates the hooks.
describe('ownership of the default node + cli.js command', () => {
  const DEFAULT_BASE = '/usr/bin/node /opt/dist/packages/sessiontrace/cli.js'

  it('re-install recognises its own entries instead of duplicating them', () => {
    const settings: Record<string, unknown> = {}
    installHooks(settings, DEFAULT_BASE)
    const snapshot = JSON.stringify(settings)
    const report = installHooks(settings, DEFAULT_BASE)
    expect(report.added).toEqual([])
    expect(JSON.stringify(settings)).toBe(snapshot)
  })

  it('uninstall removes entries installed with the default command', () => {
    const settings: Record<string, unknown> = {}
    installHooks(settings, DEFAULT_BASE)
    expect(uninstallHooks(settings).removed.sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort())
    expect(settings).toEqual({})
  })

  it('still leaves unrelated hook-handler commands from other tools alone', () => {
    const settings: Record<string, unknown> = {
      hooks: { Stop: [{ matcher: '*', hooks: [{ type: 'command', command: '/opt/other/cli.js hook-handler --event Stop' }] }] },
    }
    uninstallHooks(settings)
    expect(settings).toEqual({
      hooks: { Stop: [{ matcher: '*', hooks: [{ type: 'command', command: '/opt/other/cli.js hook-handler --event Stop' }] }] },
    })
  })
})
