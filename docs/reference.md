# Reference

_Part of the [sessiontrace docs](../README.md#documentation)._

## How it reads data

**Claude Code** stores session transcripts as JSONL at `~/.claude/projects/<sanitized-path>/<session-id>.jsonl`. Each assistant entry contains model name, token usage (input, output, cache read, cache write), tool_use blocks, and timestamps.

**Codex** stores sessions at `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` with `token_count` events containing per-call and cumulative token usage, and `function_call` entries for tool tracking.

**Cursor** stores session data in a SQLite database at `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` (macOS), `~/.config/Cursor/User/globalStorage/state.vscdb` (Linux), or `%APPDATA%/Cursor/User/globalStorage/state.vscdb` (Windows). Token counts are in `cursorDiskKV` table entries with `bubbleId:` key prefix. Read with Node's built-in `node:sqlite`, read-only. Parsed results are cached in `cursor-results.json` in the cache directory (`~/.cache/sessiontrace`, or `SESSIONTRACE_CACHE_DIR`), up to 8 entries per file (one per database and window floor: today, week, 30 days and month share one entry; at most 128 MiB per file). The cache is keyed by the size, modification time, change time, inode and device of the database file and of its `-wal` file (Cursor keeps new rows in the WAL until its own checkpoint), so new usage appears on the next refresh even before Cursor checkpoints. While Cursor is open the page re-parses in the background (at most one parse at a time, the previous result is shown meanwhile). In `serve` a new row can take up to about three 60 s cache intervals plus the time of any queued parses to show (typically about two minutes; one measured run took 126 s): the result served from the in-memory caches is refreshed in the background, and a refresh sees the data as of the moment its parse started. Switching between periods is instant only while Cursor is idle or closed. The file holds prompt text and is created readable by you only. A cache file from an older version is ignored and rebuilt once. The read runs in a worker thread (`cursor-worker.js`, shipped next to `cli.js`) in bounded key-range batches, so `sessiontrace serve` stays responsive even on a database of many GB; the first parse of a window can take tens of seconds. `serve` answers the other providers at once and shows a one-line banner ("Cursor is loading") until the Cursor part is ready; one-shot commands (`report`, `export`, `status`, ...) wait for it. If the parse fails (database locked by Cursor, unreadable, unrecognised format, worker crash or timeout) the last result keeps being shown, the banner names the reason, the failure is also written to stderr, and a failed refresh is not retried for 5 minutes (doubling up to 30). Cursor usage is read from the per-message token counts only; sessions without them are not shown here (the Work Log still sees them). On Ctrl+C `serve` exits at once; its exit status is 137 (the process is killed instead of waiting) only in the rare case that a native sqlite call inside the worker does not return within 800 ms.

**OpenCode** stores sessions in SQLite databases at `~/.local/share/opencode/opencode*.db`. sessiontrace queries the `session`, `message`, and `part` tables read-only, extracts token counts and tool usage, and recalculates cost using the LiteLLM pricing engine. Falls back to OpenCode's own cost field for models not in our pricing data. Subtask sessions (`parent_id IS NOT NULL`) are excluded to avoid double-counting. Supports multiple channel databases and respects `XDG_DATA_HOME`.

**Pi / OMP** stores sessions as JSONL at `~/.pi/agent/sessions/<sanitized-cwd>/*.jsonl` (Pi) and `~/.omp/agent/sessions/<sanitized-cwd>/*.jsonl` (OMP). Each assistant message carries token usage (input, output, cacheRead, cacheWrite) plus inline `toolCall` content blocks. sessiontrace extracts token counts, normalizes tool names to the standard set (`bash` -> `Bash`, `dispatch_agent` -> `Agent`), and pulls bash commands from `toolCall.arguments.command` for the shell breakdown.

sessiontrace reads these files, deduplicates messages (by API message ID for Claude, by cumulative token cross-check for Codex, by conversation/timestamp for Cursor, by session+message ID for OpenCode, by responseId for Pi/OMP), filters by date range per entry, and classifies each turn.

## Environment variables

| Variable | Description |
|----------|-------------|
| `CLAUDE_CONFIG_DIR` | Override Claude Code data directory (default: `~/.claude`) |
| `CODEX_HOME` | Override Codex data directory (default: `~/.codex`) |
| `SESSIONTRACE_WORKLOG_FILE` | Work Log report log file (see [Work Log](work-log.md#work-log)) |
| `SESSIONTRACE_RECAP_CLI` | Work Log recap CLI: `auto`, `claude`, `cursor-agent` or `off` |
| `SESSIONTRACE_LOG_SOURCE` | Default `--source` label of `sessiontrace log` |
| `SESSIONTRACE_PROJECT_DIR` | Default project of `sessiontrace mcp` when the client does not set `CLAUDE_PROJECT_DIR` (see [MCP server](debugging.md#mcp-server-agents-ask-about-their-sessions)) |
| `SESSIONTRACE_CRAFTFLOW_ROOTS` | Craftflow view scan roots, colon-separated; beats config `craftflowMetrics.scanRoots` (see [Craftflow](debugging.md#craftflow)) |
| `SESSIONTRACE_CRAFTFLOW_EXCLUDE` | Craftflow view excluded folders, colon-separated absolute paths; replaces config `craftflowMetrics.exclude` when defined, empty means no excludes |

## Project structure

```
src/
  cli.ts          Commander.js entry point
  dashboard.tsx   Ink TUI (React for terminals)
  parser.ts       JSONL reader, dedup, date filter, provider orchestration
  models.ts       pricing (bundled LiteLLM snapshot, opt-in refresh), cost calculation
  classifier.ts   13-category task classifier
  compare-stats.ts Model comparison engine (metrics, category breakdown, working style)
  types.ts        Type definitions
  format.ts       Text rendering (status bar)
  menubar-json.ts Compact JSON payload for status bars (`status --format menubar-json`)
  export.ts       CSV/JSON multi-period export
  config.ts       Config file management (~/.config/sessiontrace/)
  currency.ts     Currency conversion, exchange rates, Intl formatting
  dashboard/
    theme.ts      Color theme definitions (DEFAULT_THEME, getTheme, THEMES)
  live-sessions.ts Liveness logic (LIVE_THRESHOLD_MS, BURN_WINDOW_MS, buildTopSnapshot)
  top.tsx         Ink TUI for tt top (live session monitor, adaptive refresh)
  sqlite.ts       SQLite adapter (lazy-loads node:sqlite)
  cursor-cache.ts Cursor result cache (file-based, atomic, auto-invalidating)
  providers/
    types.ts      Provider interface definitions
    index.ts      Provider registry (lazy-loads Cursor, OpenCode)
    claude.ts     Claude Code session discovery
    codex.ts      Codex session discovery and JSONL parsing
    cursor.ts     Cursor provider (cache, pricing, diagnostics); the SQLite read is split into
    cursor-db.ts  key-range, byte-budgeted batch reads and bubble parsing
    cursor-task.ts, cursor-worker.ts, cursor-worker-runner.ts, cursor-flight.ts
                  the worker thread (built as cursor-worker.js), its runner and single flight
    opencode.ts   OpenCode SQLite session discovery and parsing
    pi.ts         Pi/OMP agent JSONL session discovery and parsing
  mcp/
    protocol.ts   MCP JSON-RPC over stdio (dual-era: 2026-07-28 and the initialize handshake)
    tools.ts      `sessiontrace mcp` tools over the scanner, cost parsers, index and anomaly detectors
    view.ts       Project scoping, snippets and secret redaction for tool results
```
