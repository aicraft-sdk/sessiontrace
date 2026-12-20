# Debugging, alerts, MCP and Craftflow

_Part of the [sessiontrace docs](../README.md#documentation)._

## Session debugger

Open a session in the Context Timeline (`sessiontrace serve`) and pick **Debug** next to Diagram and List. It answers "what went wrong in this session?":

- **Context per call**: one bar per model call with the tokens the model read (input, cache read and cache write), main agent and subagents in different colors, the context window as the top rule, compactions as dashed lines and API errors or retries as red marks. Hover a bar for its time, model, output, stop reason and tools.
- **Agents**: one lane per agent on a shared time axis (the main agent and each subagent, named by its type), with a tick per model call, a dot per error, and its calls, output and peak context.
- **Stop reasons**: how each call ended (`tool_use`, `end_turn`, `max_tokens`, `refusal`...) and the turns that died on an API error.
- **Issues**: retries (with attempt and wait), API errors, failed tool calls, replies cut at the output limit, notifications and the end of the session, in order.
- **Model calls**: the per-call table.

Claude Code sessions are read from the transcript (`~/.claude/projects/`) plus the hook events, so the debugger works for sessions recorded before the hooks were installed. Cursor sessions come from the hooks alone: no per-call usage, but failed tools, compactions (with the context size), subagents, errored stops and the session end. The same data is available as JSON from `GET /api/debug.json?session=<id>`.

## Alerts

Local rules that tell you when a session is running away. Hooks check them as the agent works; nothing is sent anywhere unless you choose a webhook yourself.

```bash
sessiontrace alerts add --name "big session" --metric session_cost --gt 5 --notify desktop
sessiontrace alerts add --name "stuck" --metric retry_loop --gt 0 --notify desktop
sessiontrace alerts check              # what the newest session would trigger now (sends nothing)
sessiontrace alerts history            # alerts that fired recently
```

| Metric | Fires when |
|---|---|
| `session_cost` | One session has cost more than the limit (USD, the same total the tracker shows). |
| `retry_loop` | A session has more than the limit of tool calls stuck in retry loops (the same detector as the timeline's anomalies). |
| `spend_24h`, `spend_hourly` | Spend counted from hook token counts (Cursor; Claude Code hooks carry no token usage). |

A session is read at most every 30 seconds, and each rule alerts once per session per cooldown.

## MCP server: agents ask about their sessions

`sessiontrace mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server on stdio, so Claude Code, Cursor or any MCP client can ask what a session did, why it failed and what it cost, mid-task. It reads the same local data as `serve` (no server needs to be running), is read-only, and makes no network calls. Your agent's client starts it and it stops when the client does.

**Claude Code** (all projects):

```bash
claude mcp add --scope user sessiontrace -- sessiontrace mcp
```

**Cursor**: add it to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "sessiontrace": {
      "command": "sessiontrace",
      "args": ["mcp"],
      "env": { "SESSIONTRACE_PROJECT_DIR": "${workspaceFolder}" }
    }
  }
}
```

Without a global install, use `npx -y sessiontrace mcp` as the command. With only the Mac app, point the command at its bundled engine: `"/Applications/sessiontrace.app/Contents/MacOS/sessiontrace-node"` with args `["/Applications/sessiontrace.app/Contents/Resources/engine/sessiontrace/cli.js", "mcp"]`.

| Tool | What it answers |
|------|-----------------|
| `get_session` | What a session did and why it stopped: tool calls and which failed, API errors (rate limits, overload), compactions, subagents, detected problems (retry loops, slow commands, huge outputs) and cost by model and activity. With no arguments it explains the current session. |
| `list_sessions` | Recent sessions with status (`live`, `stopped`, `failed`, `ended`, `idle`), times, cost and model. |
| `session_timeline` | A page of one session's events, newest first, filterable by tool, time and errors. |
| `compare_sessions` | Two sessions side by side: cost, tokens, duration, tool errors, anomalies and where their tool calls diverge. |
| `search_sessions` | Which sessions mention some text (a file, an error, a command), by prompt, tool call or tool output; reads the transcripts, no hooks needed. |
| `search_events` | Tool calls and prompts across sessions by text, tool or failure (reads the index the hooks feed). |
| `cost_summary` | Spend for today, a week, 30 days, the month or all time, by provider, model, project and day. |

- **Which project.** Results default to the project the agent works in: `CLAUDE_PROJECT_DIR` (Claude Code sets it), else `SESSIONTRACE_PROJECT_DIR`, else the server's working directory. When a client starts the server in your home folder, there is no default and results cover every project. Every tool takes `project` (a path, part of a name, or `"*"` for all).
- **What leaves the machine.** Nothing, from sessiontrace. But a tool result goes into the agent's context, and the agent sends its context to its model provider. So results are metadata (tools, times, counts, error kinds, costs) plus short snippets of tool input and error text, passed through the same secret redaction as the Work Log (best effort, not a guarantee). Tool output and prompt text are only included when the agent asks for them with `include_text`.
- **Session data.** Live status, stop reasons and API errors come from the hooks (`sessiontrace init-hooks`, see below); without them, Claude Code sessions still show from their transcripts, and costs from every provider's own data. Costs are USD at API list prices. The part of a cost that is an estimate (see [Estimated costs](usage.md#estimated-costs)) comes back as `estimatedUSD` with a note; while Cursor's database is still being read in the background, answers say that too instead of waiting for it.
- **Protocol.** MCP `2026-07-28` (stateless, `server/discover`) and the `initialize` handshake of `2025-11-25` back to `2024-11-05`, tools only. stdout carries only protocol messages; warnings go to stderr.

## Context Timeline on a large history

`sessiontrace serve` reads the Claude transcripts under `~/.claude/projects` and the live-capture store (`~/.claude/state/context-timeline/events`) for the Context Timeline. Both can reach several GB, so the routes never load them whole:

- `GET /api/sessions.json` summarizes sessions from per-file aggregates, streaming one file at a time (memory stays flat; on a 4.6 GB transcript tree plus a 1.8 GB capture store a cold scan took about 35 s at about 215 MB RSS). The aggregates are cached in memory by file path, mtime, size and inode, so the next call re-reads only files that changed (about 0.4 s warm), and concurrent calls share one scan. The answer equals what loading every event and grouping them gave, including subagent transcripts, refused symlinks, skipped malformed lines and the de-duplication of a synthesized tool call against its live capture. That de-duplication is global, as before: a live capture event removes the synthesized twin with the same hook type and tool id whichever session it is filed under. A change to a live-capture file re-reads only the cached transcripts that hold a tool id it added or removed, not every transcript.
- **Cache cap (known limit).** The in-memory aggregates are kept for up to 50,000 transcripts (least recently used leave first, never one used in the current scan) and, separately, up to 50,000 live-capture files; live-capture entries are never evicted by the transcript cap because a deleted or rewritten live file has to invalidate the transcripts it deduped. Above 50,000 transcripts the cached 50,000 stay warm and only the overflow is re-read on every call (a warning on stderr states how many; 50,002 files re-read 2 per call, not all of them). Above the live-file cap (`maxLiveEntries`, default 50,000) the oldest live entry is dropped and every live file and every transcript is re-read on each call until the live files fit again (always correct, slow). Not guaranteed identical between query shapes: a tool event exactly on a `?since=`/`?until=` window boundary can be de-duplicated against a live event outside the window by `sessions.json` but not by a windowed `timeline.json`.
- `GET /api/timeline.json` and `/events.json` return the last 24 hours when no `session` or `since` is given. `?since=<ISO>` and `?until=<ISO>` set the window (they must be ISO 8601, so `since=1` is a 400, and `since` after `until` is a 400), `?all=1` or `?all=true` returns everything, and `?session=<id>` returns that session whatever its age (it reads only the files containing it; the first such call after a start does one cold scan to find them, and an unknown id is remembered for up to 5 s, and only while the transcript and live-capture files are unchanged (a cheap directory listing is compared, no file is read), so repeated lookups do not re-scan but a session created a moment later is found at once). Files older than `since` are skipped by mtime, so the window is cheap. **Caveat:** a file whose mtime predates `since` is never opened, so a transcript copied or rsynced with its old mtime preserved (`cp -p`, `rsync -t`) can hold in-window events that a windowed request misses. Use `?all=1` or `?session=` for those.
- Only 1 timeline scan runs at a time (a scan that runs into the size cap peaks near 400 MB of heap); up to 4 more wait up to 3 s for the slot, and the rest get `503 {"error","code":"timeline_busy"}` with `Retry-After`. A scan stops when its client disconnects. The slot is held until the response has been fully sent or its connection closed, not just until the scan ends, because the JSON stays in memory until the last byte is flushed; once the response is being written, a client that makes no write progress for 30 s is disconnected (a warning goes to stderr), which frees the slot. Node re-checks a large pending write once before giving up, so a fully stalled client of a very large body is cut off after 30 s, or up to about twice that for a very large body (measured about 66 s). The clock does not run during the scan, so a scan longer than 30 s still answers. When a folder or file cannot be read (permissions, a transient I/O error), sessions already cached from it (live captures and transcripts alike) stay in `/api/sessions.json` and the response carries `X-Timeline-Partial: 1`. **Known gap:** `?session=<id>` can attempt a retained transcript or live file that failed to read transiently, but not one retained only because its whole folder could not be listed; for such a session it returns `[]` with the partial header until the folder is readable again.
- The same bound applies outside `serve`: the interactive dashboard's timeline view (`t` in `sessiontrace today|month|billing`) reads only the last 24 hours through the same scanner (a too-large, partial or failed read shows a one-line notice in the view instead of crashing), and `sessiontrace top` (also `--json` and live mode) streams only live-capture files modified in the last 24 hours, reduced to one entry per session and cached per file so a refresh re-reads only files that changed. Both used to load the whole history (the dashboard ran out of memory; `top --json` peaked near 3.7 GB). **Known gaps (still unbounded):** `sessiontrace reindex` loads the live store and the synthesized transcripts whole (about 3 GB peak, one after the other), and the all-time usage parser, reached by `/api/tracker.json?period=all`, `/api/tracker-sessions.json?period=all` and the `/api/tracker-session.json` fallback to all-time for an id outside the selected period (the Context Timeline "see token usage →" link for such a session), parses every session. Measured serve RSS is about 1.1-1.9 GB, up to about 2.35 GB under 6 concurrent heavy requests (heap limit about 4.1 GB); it never crashed. **Caveats for these two readers:** like the windowed routes, a live-capture file whose mtime predates the window (`cp -p`, `rsync -t`) is never opened. A live-capture file that cannot be read (permissions, I/O error) or is over the 128 MiB cap is not cached as empty: `top` keeps the file's previous liveness if it had one, flags the snapshot (`livenessPartial: {unreadable, oversize}` in `top --json`, present only then; a yellow note in the TUI footer) and retries unreadable files on the next refresh. Behavior change: a session with no live-capture events in the last 24 h but fresh cost data now shows as `live` (cost-only rule) where the retired whole-store read could show it `idle`. An empty dashboard timeline says "No timeline events in the last 24 h." (the init-hooks hint appears only when no notice is shown). A frozen-allowlist spec (`src/timeline/no-load-everything.spec.ts`) fails on any other source file that mentions the identifiers `readEvents` or `synthesizeClaudeTimeline` outside comments (imports, aliases, references and re-exports included).
- A request that fails or would build more than 128 MiB of serialized JSON answers 5xx JSON, never plain text: `500 {"error","code"}` with a generic message (the detail goes to the server's stderr), or `503 {"error","code":"timeline_too_large"}` asking you to narrow with `since`, `until` or `session`. Opening the very largest session with `?session=` can also return `timeline_too_large` (a clean error, not a crash).
- If a file could not be read (permissions, a transient I/O error), a project directory could not be listed, or a file is over the 128 MiB per-file cap, the answer is still returned but carries `X-Timeline-Partial: 1` (the `sessions.json` body stays a plain array). Unreadable files are retried on the next call; they are never remembered as empty.

## Workflows

The **Workflows** tab (`#/workflows`) shows how your agents were driven in the chosen period, for everyone: subagent runs by type (`Task`/`Agent` tool calls), skill runs (`Skill` tool calls) and the slash commands you typed, overall and per project. The counts come from Claude Code transcripts (the same files Token Tracker reads), so nothing needs installing; no phases are guessed. Other providers show an empty result with a note. If a project uses Craftflow, its summary appears below with a link to the full Craftflow page; otherwise the tab offers the [Craftflow](https://craftflow.build-loop.com/) install link and a re-check.

## Craftflow

`sessiontrace serve` also has a **Craftflow** view (`http://127.0.0.1:7878/#/craftflow`) that replaces the standalone metrics dashboard. It scans folders for `.craftflow/state/workflows/*.json` and `*.events.jsonl` and shows, per project, how many workflows ran, how long they took, rework rate, remediations, stop failures and per-agent and per-phase totals, with a host split (Claude Code, Cursor, unknown). It reads local files only and never sends anything anywhere.

**Where it looks.** In this order: `SESSIONTRACE_CRAFTFLOW_ROOTS` (colon-separated folders), else `craftflowMetrics.scanRoots` in `~/.config/sessiontrace/config.json`, else, when *Look inside project folders* is on (see [Work Log](work-log.md#work-log)), the projects the Work Log saw in the last 90 days that contain `.craftflow/state/workflows`. The env variable beats the config key. Roots you name are scanned whatever that setting says.

**What it skips.** `SESSIONTRACE_CRAFTFLOW_EXCLUDE` (colon-separated absolute paths) or, when that variable is not defined, `craftflowMetrics.exclude`. When the variable is defined it replaces the config list entirely, and an empty value means no excludes. Entries are matched by path spelling and also by file identity, so a symlink, a different case or the macOS firmlink spelling (`/System/Volumes/Data/...`) of an excluded folder is skipped too. Excluded folders are never entered; non-absolute entries are ignored with one warning on stderr.

```json
{ "craftflowMetrics": { "scanRoots": ["/path/to/projects"], "exclude": ["/path/to/projects/private-one"] } }
```

Unlike the Work Log keys, `craftflowMetrics` is read on every request, so an edit shows up without restarting `serve` (the answer is memoized for 60 seconds).

**Limits.** One scan visits at most 20,000 folders, reads at most 256 MiB of workflow files and stops after 60 seconds; when a limit is hit the response says so in `diagnostics.truncated`. Answers are cached for 60 seconds and served stale-while-revalidate (a stale answer is served for up to 300 seconds while a fresh scan runs; a scan that hangs is abandoned after 120 seconds).

**Loopback only.** `GET /api/craftflow-metrics.json` (optional `path=` project prefix) answers only requests whose `Host` is `127.0.0.1`, `localhost` or `[::1]`; any other `Host` gets 403.
