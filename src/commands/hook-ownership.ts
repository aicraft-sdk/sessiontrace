// Which hook commands tokentracker owns. install/uninstall/status only ever touch entries this matches, so it must
// recognise every command shape tokentracker writes and nothing else:
//   - `tokentracker hook-handler …`                              (short form, --command tokentracker)
//   - `/usr/bin/node /…/tokentracker/cli.js hook-handler …`       (the default: node + absolute cli.js path)
//   - `"C:\…\node.exe" "C:\…\tokentracker\cli.js" hook-handler …` (quoted paths)
//   - `/…/bin/tokentracker hook-handler …`                        (the npm bin shim by path)
// Anchored on path/token boundaries: `<other tool> hook-handler …`, `/home/me/tokentracker-notes/lint hook-handler` and
// `other hook-handler --provider cursor --verbose` are not ours, because uninstall deletes whatever this matches.
const OWNED_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s\\/"'])tokentracker(?:\.cmd|\.exe)?["']?\s+hook-handler\b/,
  /[\\/]tokentracker[\\/](?:[^\s"']*[\\/])?cli\.[cm]?js["']?\s+hook-handler\b/,
  // The exact Cursor command tokentracker generates, end-anchored, so it is recognised wherever cli.js lives (a dev
  // bundle, a renamed install). Older builds wrote it with Claude event names into .cursor/settings.json.
  /\shook-handler --provider cursor --event (?:beforeSubmitPrompt|afterShellExecution|afterMCPExecution|afterFileEdit|stop|SessionStart|PreToolUse|PostToolUse|Stop)$/,
]

export function isTokentrackerHookCommand(cmd: string): boolean {
  return OWNED_PATTERNS.some((re) => re.test(cmd))
}
