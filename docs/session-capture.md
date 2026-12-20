# Session capture (Claude Code, Cursor, cloud)

_Part of the [sessiontrace docs](../README.md#documentation)._

## Claude Code session capture

Claude Code usage is read from its transcripts (`~/.claude/projects/`) with no setup. To also capture each session live for the Context Timeline, install Claude Code hooks:

```bash
sessiontrace init-hooks                    # ~/.claude/settings.json (all projects)
sessiontrace init-hooks --scope project    # ./.claude/settings.json (this project only)
```

The hooks cover `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure` (the only event Claude Code sends for a tool call that failed, shown as an errored call with its error text and duration) and `Stop`, plus the events that help debug a session: `SubagentStart` and `SubagentStop` (subagent lanes, with the agent type and its last message), `PreCompact` and `PostCompact` (manual or auto compaction, and the summary), `Notification` (permission waits, idle prompts, usage-limit resumes), `StopFailure` (a turn that ended on an API error such as `rate_limit` or `server_error`, with the error details) and `SessionEnd` (with its reason). Every hook runs with `async: true`, so Claude Code never waits for capture, except `Stop`, `StopFailure` and `SessionEnd`: those come at the end of a turn or session, and `claude -p` stops async hooks that are still running when it exits. Rerun `init-hooks` after upgrading to add the new events and turn async on for hooks installed earlier. Running `init-hooks` again adds only what is missing, and `sessiontrace init-hooks --uninstall` removes them; both recognise hooks written under either name (`sessiontrace` or `tokentracker`). `sessiontrace doctor` checks that every event is wired and that the program and the `cli.js` each hook runs still exist (a hook installed through `npx` points into the npx cache, which npm can prune: install globally, or rerun `init-hooks`, if doctor reports it).

## Cursor session capture

Cursor cost and usage are read from Cursor's own database with no setup. To also follow Cursor agent sessions live in the Context Timeline (each prompt, shell command, MCP call and file edit), install Cursor hooks:

```bash
sessiontrace init-hooks --provider cursor                    # ~/.cursor/hooks.json (all projects)
sessiontrace init-hooks --provider cursor --scope project    # ./.cursor/hooks.json (this project only)
```

Restart Cursor so it loads the hooks, then run `sessiontrace serve`: each Cursor conversation shows up as a `cursor-<conversation id>` session. Remove the hooks with `sessiontrace init-hooks --provider cursor --uninstall` (add `--scope project` for a project install). Install and uninstall only touch sessiontrace's own entries, and also remove the entries an older version wrote by mistake into `.cursor/settings.json`.

- Only observe-only hooks are installed: `sessionStart`, `beforeSubmitPrompt`, `afterShellExecution`, `afterMCPExecution`, `afterFileEdit`, `postToolUseFailure` (tool calls that failed, timed out or were denied), `afterAgentResponse` (the agent's reply), `subagentStop` (subagent type, status, summary and duration), `preCompact` (trigger and context window size), `stop` (with its status; an errored loop is shown as an API-error stop) and `sessionEnd` (reason and duration). Hooks that approve or deny an action (shell, MCP, file reads, subagent start) are never installed, so Cursor's own approval prompts are unchanged.
- The hook never blocks Cursor: `beforeSubmitPrompt` answers `{"continue":true}` before doing anything else, every capture error is ignored (exit 0), and each entry has a 5 second `timeout` (Cursor has no async hooks, so this caps how long a stuck capture could hold the agent). Rerun `init-hooks --provider cursor` after upgrading to add the new events.
- What is stored, in the same local timeline store as Claude Code events: the prompt text, the agent's replies, shell commands with their output and duration, MCP tool names with input and result, tool failures with their error message, subagent summaries, and the path and edit count of edited files (not the edit contents). Long fields are cut at 4 KB. Your Cursor account email, model and Cursor version are never stored.
- The default hook command is `"<node>" "<path to cli.js>"` with both paths quoted; pass `--command sessiontrace` to use the short form when `sessiontrace` is on your `PATH`.
- `--git-exclude` (with `--scope project`, Claude Code or Cursor) keeps the project hooks file out of git in this clone only, so it is never committed.

### Claude Code on the web

Run `npx -y sessiontrace export-cloud` inside the cloud session to write the session to `sessiontrace-export/`, then `sessiontrace import <folder>` on your machine. The session gets a "cloud" badge. Details: [docs/claude-web-sessions.md](claude-web-sessions.md).

### Cursor cloud agents

Cloud agents only load the repository's `.cursor/hooks.json`, never `~/.cursor/hooks.json`, and send MCP calls through `postToolUse`. Run `sessiontrace init-hooks --provider cursor --cloud --command sessiontrace` in the environment's start command: it writes the checkout's hooks file with the cloud event set and keeps it out of git, so nothing is committed. Setup, port forwarding and limits: [docs/cursor-cloud-agents.md](cursor-cloud-agents.md).
