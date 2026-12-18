# Claude Code on the web sessions

Claude Code on the web runs in a cloud VM you cannot open a shell in, and sessiontrace never uploads anything. So the session travels in a file: export it inside the VM, then import it on your machine.

## 1. Export (inside the cloud session)

Install and run it from the repository folder, either yourself or by asking the agent ("run `npx -y sessiontrace export-cloud`"):

```
npx -y sessiontrace export-cloud
```

This writes `sessiontrace-export/claude-web__<project>__<session-id>.jsonl` and a `.meta.json` next to it. The `claude-web__` prefix is how sessiontrace knows the session ran in the cloud. Secret-looking values (API keys, tokens, private keys, `NAME=value` secrets) are replaced with `[redacted]`; the command prints how many. Redaction is best effort, so read the file before you share it. `--no-redact` turns it off, `--session <id>` picks another session, `--out <dir>` changes the folder.

Do not commit the folder to a branch other people can read. Ask the agent to attach or hand the file to you through the session, or push it to a private throwaway branch you delete afterwards.

## 2. Import (on your machine)

```
sessiontrace import path/to/sessiontrace-export
sessiontrace import path/to/claude-web__...jsonl
```

The transcript is copied into your Claude projects folder (`$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`), and `~/.config/sessiontrace/cloud-sessions.json` remembers it came from the cloud. The session then shows a "cloud" badge in the dashboard, and search, compare and cost work as usual. Importing the same file again changes nothing.

## Limits

- Subagent transcripts are not exported yet.
- Cursor cloud agents use hooks instead; see [cursor-cloud-agents.md](cursor-cloud-agents.md).
