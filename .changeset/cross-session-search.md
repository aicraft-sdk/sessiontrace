---
"sessiontrace": minor
---

Search across all your sessions. Type in the new search box at the top of the dashboard sidebar, run `sessiontrace search <text>` (with `--period`, `--provider`, `--project`, `--tool`, `--errors`), or let an agent call the new `search_sessions` MCP tool. It finds text in prompts, tool calls and tool output for Claude Code and Cursor sessions, newest first, straight from the session files, so it works without hooks. Secrets are hidden before matching and in snippets, and nothing leaves your machine.
