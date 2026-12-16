---
"sessiontrace": minor
---

Session debugger: a **Debug** view next to Diagram and List for each session in `sessiontrace serve`, and `GET /api/debug.json?session=<id>`. It shows the context size of every model call against the context window, compactions, API errors and retries, failed tool calls, replies cut at the output limit, stop reasons, notifications, the session end, and one lane per agent (main agent and each subagent). Claude Code sessions are read from the transcript plus the hook events; Cursor sessions from the hooks.
