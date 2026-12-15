---
"sessiontrace": minor
---

`sessiontrace mcp`: an MCP server on stdio so coding agents can ask about their own sessions. Five read-only tools: `get_session` (what a session did, which tool calls failed, API errors, compactions, detected loops and cost; the current session by default), `list_sessions`, `session_timeline`, `search_events` and `cost_summary`. It reads the same local data as `serve` without needing it to run and makes no network calls. Results default to the agent's project, return metadata and short snippets with secrets redacted (tool output and prompts only on request), and mark Cursor costs as estimates. Speaks MCP 2026-07-28 and the 2025-11-25 to 2024-11-05 handshake. Setup for Claude Code and Cursor is in the README.
