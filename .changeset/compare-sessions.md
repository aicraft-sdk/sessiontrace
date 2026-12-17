---
"sessiontrace": minor
---

Compare two sessions side by side. The new Compare page in the dashboard (`#/compare`, or the Compare links on search results and on a session page) shows cost, tokens, duration, tool errors, anomalies, the tool mix and where the two tool-call sequences diverge. `sessiontrace timeline compare <a> <b>` prints the same in the terminal, and agents can call the new `compare_sessions` MCP tool. Everything is computed from your local session files.
