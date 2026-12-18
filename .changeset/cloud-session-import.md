---
"sessiontrace": minor
---

Bring Claude Code on the web sessions home. Inside the cloud session, run `sessiontrace export-cloud`: it writes the session to `sessiontrace-export/claude-web__<project>__<session-id>.jsonl` (with secret-looking values redacted and a small `.meta.json`). On your machine, `sessiontrace import <file or folder>` adds it to your sessions, and the dashboard marks it with a "cloud" badge. Search, compare and cost work on it like any other session. Nothing is uploaded anywhere.
