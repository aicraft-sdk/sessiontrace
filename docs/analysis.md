# Optimize, compare and live monitoring

_Part of the [sessiontrace docs](../README.md#documentation)._

## Optimize

Once you know what to look for, `sessiontrace optimize` scans your sessions and your `~/.claude/` setup for the most common waste patterns and hands back exact, copy-paste fixes. By default it never writes to your files — pass `--settings` to preview the `settings.json` changes it would make, or `--apply-settings` to write them (a `settings.json.bak` backup is created first).

```bash
sessiontrace optimize                       # scan the last 30 days
sessiontrace optimize -p today              # today only
sessiontrace optimize -p week               # last 7 days
sessiontrace optimize --provider claude     # restrict to one provider
```

**What it detects**

- Files Claude re-reads across sessions (same content, same context, over and over)
- Low Read:Edit ratio (editing without reading leads to retries and wasted tokens)
- Wasted bash output (uncapped `BASH_MAX_OUTPUT_LENGTH`, trailing noise)
- Unused MCP servers still paying their tool-schema overhead every session
- Ghost agents, skills, and slash commands defined in `~/.claude/` but never invoked
- Bloated `CLAUDE.md` files (with `@-import` expansion counted)
- Cache creation overhead and junk directory reads

Each finding shows the estimated token and dollar savings plus a ready-to-paste fix: a `CLAUDE.md` line, an environment variable, a `mv` command to archive unused items, or — for unused MCP servers, ghost skills, and unused bundled skills — a `settings.json` patch (`--settings`/`--apply-settings`, above) that never overrides a tool or skill you've explicitly allowed. Findings are ranked by urgency (impact weighted against observed waste) and rolled up into an A-F setup health grade. Repeat runs classify each finding as new, improving, or resolved against a 48-hour recent window.

You can also open it inline from the dashboard: press `o` when a finding count appears in the status bar, `b` to return.

## Holdout

`optimize`'s recommendations are estimates. `sessiontrace holdout` measures what actually happened: it splits your real session history at a boundary timestamp (by default, the last time you ran `optimize --apply-settings`) and reports the measured token-usage delta between the "before" and "after" windows, with a 95% confidence interval (Welch's t-test).

```bash
sessiontrace holdout                              # since your last optimize --apply-settings
sessiontrace holdout --since 2026-08-01T00:00:00Z # explicit boundary
```

This is a retrospective natural-experiment comparison, not a randomized controlled holdout — there is no randomized cohort for a single-user CLI's own historical sessions. Windows with fewer than 20 sessions are labeled "low confidence"; windows with fewer than 2 sessions can't produce a confidence interval at all.

## Compare

Side-by-side model comparison across any two models in your session data. Pick any pair and see how they stack up on real usage from your own sessions.

```bash
sessiontrace compare                        # interactive model picker (default: all time)
sessiontrace compare -p week                # last 7 days
sessiontrace compare -p today               # today only
sessiontrace compare --provider claude      # Claude Code sessions only
```

Or press `c` in the dashboard to enter compare mode. Arrow keys switch periods, `b` to return.

**Metrics compared**

| Section | Metric | What it measures |
|---------|--------|-----------------|
| Performance | One-shot rate | Edits that succeed without retries |
| Performance | Retry rate | Average retries per edit turn |
| Performance | Self-correction | Turns where the model corrected its own mistake |
| Efficiency | Cost / call | Average cost per API call |
| Efficiency | Cost / edit | Average cost per edit turn |
| Efficiency | Output tok / call | Average output tokens per call |
| Efficiency | Cache hit rate | Proportion of input from cache |

**Per-category one-shot rates.** Breaks down one-shot success by task category (Coding, Debugging, Feature Dev, etc.) so you can see where each model excels or struggles.

**Working style.** Compares delegation rate (agent spawns), planning rate (TaskCreate, TaskUpdate, TodoWrite usage), average tools per turn, and fast mode usage.

All metrics are computed from your local session data. No LLM calls, fully deterministic.

## Top (live session monitor)

Watch active AI agent sessions in real time — token counts, burn rate, and context usage — in a unix-`top`-style TUI.

```bash
sessiontrace top                    # live TUI — press q to quit
sessiontrace top --once             # render one snapshot and exit
sessiontrace top --json             # print JSON snapshot to stdout and exit
sessiontrace top --provider cursor  # filter to Cursor sessions only
sessiontrace top --refresh 5        # poll every 5s instead of adaptive default
```

The TUI updates every 3 seconds when at least one session is live, and every 15 seconds otherwise (adaptive). Columns: STATUS (live / idle), PROJECT, MODEL, INPUT tokens, OUTPUT tokens, COST (USD), BURN/hr, CTX%.

`--json` emits:
```json
{
  "sessions": [{ "sessionId": "...", "cwd": "...", "status": "live", "modelName": "...",
                 "inputTokens": 0, "outputTokens": 0, "totalCostUsd": 0,
                 "burnRateUsdPerHour": 0, "contextPct": 0 }],
  "generatedAt": "2026-06-23T00:00:00.000Z"
}
```

A session is **live** if it received a token event within the last 10 minutes. Burn rate is computed over a rolling 30-minute window.

## Context

Show an 8-category context usage breakdown — system prompt, tools, rules, skills, MCP, subagents, summarized conversation, and conversation — with a fill ring colored by usage level.

```bash
sessiontrace context                 # one-shot breakdown for the current project
sessiontrace context --project /path # scan a specific project directory
sessiontrace context --source claude # restrict to claude | agent-loop | all (default: all)
sessiontrace context --json          # output full ContextUsage object as JSON (one-shot, ignores --watch)
sessiontrace context --watch         # re-run every 5s (default interval)
sessiontrace context --watch 10      # re-run every 10s
```

The ring color reflects usage level: yellow at ≥70% full, red at ≥90% (critical).

**`--watch` exit codes**

| Code | Meaning |
|------|---------|
| `0`  | Exited normally (Ctrl+C); context never reached critical (≥90%) during the session |
| `2`  | Context crossed the critical threshold (≥90%) at least once during the watch session |

Exit code `2` makes `--watch` scriptable — wrap it in CI or a shell alias to alert when context is dangerously full. `--json` always exits `0` and ignores `--watch`.

### Live statusline gauge

`sessiontrace context --statusline` prints a single-line gauge — e.g. `⬛ 62% · 124.0K/200.0K` — colored yellow at ≥70% full and red at ≥90% (critical), same thresholds as the full breakdown. Wire it up as a Claude Code [`statusLine`](https://docs.claude.com/en/docs/claude-code/statusline) command in `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "sessiontrace context --statusline"
  }
}
```

### Proxy (opt-in real per-tool token capture)

`sessiontrace proxy` runs a local HTTP proxy in front of the real Anthropic API to capture the actual per-tool/segment token sizes a live session sends — replacing the flat estimates `context`/`optimize` normally use with ground truth, and writing calibration constants that both estimators pick up automatically. It's entirely opt-in: nothing runs a proxy unless you explicitly start this command, and it's never required for any other `sessiontrace` feature.

```bash
sessiontrace proxy                       # listen on 127.0.0.1:7979 (default), press Ctrl+C to stop
sessiontrace proxy --port 8080           # listen on a specific port
sessiontrace proxy --upstream <url>      # override the upstream API base URL (default https://api.anthropic.com)
sessiontrace proxy --timeout-ms 10000    # upstream request timeout in ms (default 30000)
```

Point your AI coding tool's Anthropic base URL at the proxy for one session, then press Ctrl+C — it prints a ranked markdown table of the largest context consumers and writes both the table and derived calibration constants to the gitignored cache (`~/.cache/sessiontrace/`).

**Secrets discipline:** captured request bodies (prompts, tool arguments) are held in memory only for the duration of the run and never leave the machine — only the ranked table (segment names + token/byte counts, never raw content) and the numeric calibration constants derived from it are written to disk, always under the gitignored cache directory, never the repo.

## Ports (orphan process detection)

Detect processes listening on non-privileged TCP ports (`>1024`) — useful for spotting AI agent processes that are still running or occupying ports after a session ends.

```bash
sessiontrace ports               # table: PID, port, command, working directory
sessiontrace ports --json        # machine-readable JSON array
```

The `tt top` TUI also accepts `--ports` to show a live PortsPanel alongside the session list:

```bash
sessiontrace top --ports
```

Port detection uses `lsof -nP -iTCP -sTCP:LISTEN` with a 5-second timeout. Ports ≤1024 are filtered out (system services). Gracefully degrades when `lsof` is unavailable or times out, and on Windows.

## Yield (experimental)

Track whether your AI spend actually shipped to main or got reverted/abandoned.

```bash
sessiontrace yield                  # last 7 days (default)
sessiontrace yield -p today         # today only
sessiontrace yield -p 30days        # last 30 days
sessiontrace yield -p month         # this calendar month
```

Correlates AI sessions with git commits by timestamp. Sessions are categorized as:

| Category | Meaning |
|----------|---------|
| Productive | Commits from this session landed in main |
| Reverted | Commits were later reverted |
| Abandoned | No commits near session, or commits never merged |

Requires a git repository. Run from your project directory. Output shows cost and session count per category with percentages.
