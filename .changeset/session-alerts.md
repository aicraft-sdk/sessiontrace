---
"sessiontrace": minor
---

Alerts for a single runaway session. `session_cost` now measures the session that triggered the hook (its real transcript cost, the same total the tracker shows) instead of a 24-hour approximation that Claude Code sessions never reached, and the new `retry_loop` metric fires when a session has tool calls stuck in retry loops. Each rule alerts once per session per cooldown, a session is read at most every 30 seconds so the agent is not slowed down, and `sessiontrace alerts history` and `sessiontrace alerts check` show what fired and what would fire. Everything stays on your machine.
