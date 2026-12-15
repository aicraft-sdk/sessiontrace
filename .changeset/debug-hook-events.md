---
"sessiontrace": minor
---

More hook events for debugging, and hooks that no longer slow the agent down.

- Claude Code: `init-hooks` also installs `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact`, `Notification`, `StopFailure` (a turn that ended on an API error such as a rate limit) and `SessionEnd`. Every hook runs with `async: true` except `Stop`, `StopFailure` and `SessionEnd`, so Claude Code no longer waits for capture on each tool call.
- Cursor: `init-hooks --provider cursor` also installs `sessionStart`, `sessionEnd`, `postToolUseFailure`, `afterAgentResponse`, `subagentStop` and `preCompact`, and records the `stop` status (an errored loop shows as an API-error stop). `--cloud` adds the same events except `sessionStart` and `sessionEnd`, which cloud agents never send. Each entry gets a 5 second timeout.
- The timeline shows the new events with their reason and details. A session that ended on an API error or a session end counts as stopped.

Rerun `sessiontrace init-hooks` (and `--provider cursor`) after upgrading to pick them up.
