# sessiontrace in Cursor cloud agents

Cursor cloud agents run in a VM that Cursor prepares from your environment (a Build) and starts once per agent run. sessiontrace can capture each run's session there and show it in `sessiontrace serve` through Cursor's port forwarding. Nothing has to be committed to your repository: the hooks file is written inside the VM's checkout at agent start and kept out of git, so people who clone the repository never get the hooks.

## How Cursor cloud agents load hooks

These facts come from Cursor's hooks and cloud agent docs (December 2026) and shape the setup:

- **Only the project hooks file runs.** A cloud agent loads `.cursor/hooks.json` from the repository checkout, plus Team and Enterprise hooks on Enterprise plans. **User-level `~/.cursor/hooks.json` is not loaded**, so `init-hooks` with the default user scope does nothing there. (Self-hosted workers are the exception: they also run the worker's own `~/.cursor/hooks.json`.)
- **Command hooks only.**
- **No `sessionStart`, `sessionEnd`, `beforeMCPExecution` or `afterMCPExecution`.** MCP calls arrive as `postToolUse` with `tool_name` set to `MCP:<tool>`. For HTTP MCP servers, which run on Cursor's backend, the output is replaced by `{"redacted": true}`.
- **No hooks during early read-only turns.** A cloud agent can start with a few read-only exploration turns, and hooks only begin once it has a writable environment. The first prompt of a run can be missing from the timeline.
- **Builds keep disk state only.** Whatever `install` puts on disk (a global npm package) is there for every run. Running processes are not, so `serve` belongs in `start` or `terminals`.

## Setup

Set these in the environment's settings in the Cursor dashboard. A saved personal or team environment takes precedence over `.cursor/environment.json`, so nothing goes into the repository.

| Field | Command | When it runs |
|-------|---------|--------------|
| Install | `npm install -g sessiontrace` | Once per Build, kept on disk |
| Start | `sessiontrace init-hooks --provider cursor --cloud --command sessiontrace` | At every agent start, from the repository root |
| Terminal "sessiontrace" | `sessiontrace serve --port 7878` | At every agent start, kept running |

The same configuration as `.cursor/environment.json`, if you prefer to keep it in a repository you control:

```json
{
  "install": "npm install -g sessiontrace",
  "start": "sessiontrace init-hooks --provider cursor --cloud --command sessiontrace",
  "terminals": [{ "name": "sessiontrace", "command": "sessiontrace serve --port 7878" }]
}
```

If the repository already has an `install` or `start` command, append these with `&&`.

`init-hooks --cloud` does three things, and running it again changes nothing:

1. Writes sessiontrace's entries into the checkout's `.cursor/hooks.json`, keeping any hooks the repository already has.
2. Installs the cloud event set: `beforeSubmitPrompt`, `afterShellExecution`, `postToolUse` (with the matcher `^MCP:`, so only MCP calls; shell commands and edits come from their own hooks), `afterFileEdit`, `postToolUseFailure`, `afterAgentResponse`, `subagentStop`, `preCompact` and `stop`. `sessionStart` and `sessionEnd` are left out because cloud agents never send them.
3. Keeps the file out of git in this clone only (`--git-exclude`). An untracked file gets a line in `.git/info/exclude`, which is never pushed. If the repository tracks `.cursor/hooks.json`, the file is marked `skip-worktree`, so the agent cannot stage or commit the change.

It runs in `start` rather than `install` because a run on a feature branch checks out that branch after the Build. The `start` command writes the file again for whatever the agent checked out.

In a multi-repo environment, each repository's `.cursor/hooks.json` runs from that repository's folder. Run the `init-hooks` command in each repository you want captured.

## Viewing a run

While the agent runs, open the **Forwarded Ports** menu in the Agents Window. Port 7878 appears under **Detected**, or is forwarded automatically when **Auto-Forward Ports** is on. Open it in the internal browser. Each Cursor conversation is a `cursor-<conversation id>` session in the Context Timeline. It shows as live capture from its first event, since cloud agents never send a session start.

The data lives in the VM's home folder (`~/.claude/state/context-timeline/`), so each run is its own session, and the data is gone when the VM is.

## What is captured

The same as the Cursor app, without the session start and end: prompts, the agent's replies, shell commands with output and duration, file edit paths and counts, MCP tool names with input and duration, failed tool calls, subagent results, compactions and stops. For HTTP MCP servers the result is not available (Cursor redacts it), and the call is marked as an error when Cursor says so. Cursor's account email, model and version are never stored.

## Removing it

`sessiontrace init-hooks --provider cursor --scope project --uninstall` removes sessiontrace's entries and leaves any other hooks. The exclude line stays. It is harmless, and it only exists in that clone.

## Local use of the same flags

`--git-exclude` also works on a laptop with `--scope project`, for Claude Code (`.claude/settings.json`) or Cursor. Use it when you want project hooks in a clone without committing them.
