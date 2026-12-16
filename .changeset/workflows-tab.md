---
"sessiontrace": minor
---

Dashboard: a new Workflows tab replaces the Craftflow tab in the sidebar. For everyone, it counts subagent runs by type, skill runs and slash commands from Claude Code transcripts, overall and per project, with "See all" pages. When a project uses Craftflow, a summary links to the full Craftflow page; when none does, the tab explains why (including when project folders are off) and links to https://craftflow.build-loop.com/ with a "Check again" button. Craftflow is only scanned while one of these pages is open. New endpoint: `/api/workflows.json?period=&provider=`.
