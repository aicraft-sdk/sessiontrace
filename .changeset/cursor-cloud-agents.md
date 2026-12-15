---
"sessiontrace": minor
---

Cursor cloud agents. Cloud agents only load the repository's `.cursor/hooks.json` (never `~/.cursor/hooks.json`), never send `sessionStart` or `afterMCPExecution`, and report MCP calls as `postToolUse` with `MCP:<tool>`. Setup guide: `docs/cursor-cloud-agents.md`.

- `init-hooks --provider cursor --cloud` writes the project hooks file with the cloud event set (`postToolUse` limited to MCP tools by the matcher `^MCP:` in place of `afterMCPExecution`) and keeps the file out of git. Switching between the local and cloud sets removes sessiontrace's entries from the other set, so an MCP call is never recorded twice.
- `init-hooks --git-exclude` (with `--scope project`, Claude Code or Cursor) keeps the hooks file out of git in this clone only: an untracked file is added to `.git/info/exclude`, a tracked one is marked skip-worktree. Running it again changes nothing.
- `hook-handler --provider cursor --event postToolUse` records MCP calls as `mcp__cursor__<tool>` with input and duration. A redacted output (HTTP MCP servers) is not stored, and the call is marked as an error when Cursor says so. Other tools are ignored, since their own hooks already record them.
- A Cursor session shows as live capture from its first event, instead of as historical until its first stop.
