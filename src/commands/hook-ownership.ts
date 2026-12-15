import { CURSOR_ALL_HOOK_EVENTS } from '../timeline/normalize-cursor.js'

// Which hook commands sessiontrace owns. install/uninstall/status only ever touch entries this matches, so it must
// recognise every command shape sessiontrace (or tokentracker, its old name) writes and nothing else:
//   - `tokentracker hook-handler …`                              (short form, --command tokentracker)
//   - `/usr/bin/node /…/tokentracker/cli.js hook-handler …`       (the default: node + absolute cli.js path)
//   - `"C:\…\node.exe" "C:\…\tokentracker\cli.js" hook-handler …` (quoted paths)
//   - `/…/bin/tokentracker hook-handler …`                        (the npm bin shim by path)
// Anchored on path/token boundaries: `<other tool> hook-handler …`, `/home/me/tokentracker-notes/lint hook-handler` and
// `other hook-handler --provider cursor --verbose` are not ours, because uninstall deletes whatever this matches.
// Each shape is recognised for `sessiontrace` (the package name since 0.3.0, so `npm i -g sessiontrace` installs to
// …/node_modules/sessiontrace/cli.js) and for `tokentracker` (the old name, still a bin alias).

// Cursor event names plus the Claude names older builds wrote.
const CURSOR_COMMAND_EVENTS = [...CURSOR_ALL_HOOK_EVENTS, 'SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'].join('|')

const OWNED_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s\\/"'])(?:sessiontrace|tokentracker)(?:\.cmd|\.exe)?["']?\s+hook-handler\b/,
  /[\\/](?:sessiontrace|tokentracker)[\\/](?:[^\s"']*[\\/])?cli\.[cm]?js["']?\s+hook-handler\b/,
  // The exact Cursor command tokentracker generates, end-anchored, so it is recognised wherever cli.js lives (a dev
  // bundle, a renamed install). Older builds wrote it with Claude event names into .cursor/settings.json.
  new RegExp(`\\shook-handler --provider cursor --event (?:${CURSOR_COMMAND_EVENTS})$`),
]

export function isOwnHookCommand(cmd: string): boolean {
  return OWNED_PATTERNS.some((re) => re.test(cmd))
}
