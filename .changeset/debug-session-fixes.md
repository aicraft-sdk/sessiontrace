---
"sessiontrace": patch
---

Session tracking fixes found by an end-to-end check with Claude Code 2.1 transcripts and hook payloads and Cursor hook payloads:

- `init-hooks` recognises hooks installed under the `sessiontrace` name, so running it twice no longer duplicates every hook and `--uninstall` removes them. It also installs `UserPromptSubmit` and `PostToolUseFailure` (failed tool calls, with error text and duration).
- `doctor` checks only sessiontrace's own hooks, finds `node` on PATH, and reports a hook whose `cli.js` is gone.
- Claude Code costs and counts: tools on later lines of a streamed response are no longer lost, API error messages are not model calls, 1-hour cache writes are priced at 2x input, and subagent transcripts count in their parent session.
- Context Timeline: failed tool calls are marked as errors and named, compactions appear as `SessionStart (compact)`, and prompts sent with an image or attachment are shown.
- Cursor: calls are grouped by the conversation id from the row key when Cursor leaves `conversationId` empty (current builds), instead of all landing in `unknown`.
