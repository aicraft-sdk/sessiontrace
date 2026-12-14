import { describe, it, expect } from 'vitest'
import { isTokentrackerHookCommand } from './hook-ownership.js'

describe('isTokentrackerHookCommand', () => {
  it.each([
    'tokentracker hook-handler --event Stop',
    '/opt/node22/bin/node /home/u/ai-craft/dist/packages/tokentracker/cli.js hook-handler --event PreToolUse',
    '/usr/bin/node /usr/lib/node_modules/@ai-craft/tokentracker/cli.js hook-handler --provider cursor --event stop',
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@ai-craft\\tokentracker\\cli.js" hook-handler --provider cursor --event afterFileEdit',
    '/home/u/.npm-global/bin/tokentracker hook-handler --event Stop',
    'tokentracker.cmd hook-handler --event Stop',
    '"/n" "/tmp/dev/entry.mjs" hook-handler --provider cursor --event afterShellExecution',
  ])('owns %s', (cmd) => {
    expect(isTokentrackerHookCommand(cmd)).toBe(true)
  })

  it.each([
    'other hook-handler --provider cursor --verbose',
    'other hook-handler --provider cursor --event stop --extra',
    '/home/me/tokentracker-notes/bin/lint hook-handler --x',
    'mytokentracker hook-handler --event Stop',
    'node /opt/other/cli.js hook-handler --event Stop',
    'python3 ~/.claude/context-timeline.py',
    'echo tokentracker; ./hook-handler',
  ])('does not own %s', (cmd) => {
    expect(isTokentrackerHookCommand(cmd)).toBe(false)
  })
})
