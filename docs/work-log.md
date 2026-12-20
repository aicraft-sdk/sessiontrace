# Work Log

_Part of the [sessiontrace docs](../README.md#documentation)._

## Work Log

`sessiontrace serve` also serves a **Work Log**, your journal and timesheet: how long your coding agents worked today, yesterday, this week and over time, per project, the tasks behind that time and what shipped. Costs live in Token Tracker (the Work Log's *Costs* link opens it for the same period). On Week, *Copy timesheet (CSV)* copies one row per day and project with its active minutes, ready to paste into a spreadsheet. Open `http://127.0.0.1:7878/#/worklog/today` (Today, Yesterday, Week and Insights tabs). Every number (sessions, active time, task lists, shares) is computed by code from local data; the only model-written text is the optional one-sentence recap of a finished day.

**What it shows.** Per project and day: session bars, active time (points at most 45 minutes apart form one session; a session starts 5 minutes before its first point), and the tasks behind them, with Done/Doing status. Week has Monday weeks with step arrows. Insights covers 7/30/90 days or all history with a 26-week heatmap and per-project detail. Projects can be hidden (kept in your browser's `localStorage` as `tt.worklog.hidden`; totals stay server-computed). `wallActiveMs` is the wall-clock union of the shown projects' sessions, `activeMs` the per-project sum (agents running in parallel count twice).

**Sources (no setup).** Claude Code transcripts (`~/.claude/projects`, honoring `CLAUDE_CONFIG_DIR`), Cursor chats (`state.vscdb`, `ai-code-tracking.db`, `cursor-agent` transcripts), and the optional report log written by `sessiontrace log`. Reported tasks replace the derived title of the session they overlap. Paths under your temp dirs, `~/.claude`, `~/.cursor`, `~/.codex` and `worklog.excludePaths` are dropped and counted as excluded projects.

**Project folders (off by default).** A project is the folder the session ran in, as the transcript records it; nothing inside that folder is opened. Turn on *Look inside project folders* in Settings (`projectFolders.read: true` in `config.json`, or `SESSIONTRACE_READ_PROJECT_FOLDERS=1`, which wins) to fold subfolders and git worktrees into their repository (by checking for `.git`), to name Cursor CLI sessions by project, and to let Craftflow find `.craftflow` folders in your projects. It checks for those entries only and never reads your code. On macOS, each protected folder (Documents, Desktop, Downloads) asks for access once, and the unsigned Mac app may be asked again after an update. The setting takes effect within a few seconds, without restarting `serve`.

**Privacy.** The Work Log reads your local files and never sends anything anywhere except the recaps described below. Task titles come from Claude's `ai-title`, Cursor's chat name, or the first 80 characters of your first prompt. **A first-prompt title can show a secret you pasted into a prompt.** Titles and report text are passed through a redaction filter, but redaction is best effort, not a guarantee: never put secrets in a prompt or a report. Reports are redacted when written, with a note on stderr.

**Loopback only.** The Work Log routes answer only requests whose `Host` is `127.0.0.1`, `localhost` or `[::1]` (and refuse cross-origin requests). With `serve --host 0.0.0.0` or a LAN IP they return 403 to every other device, while Token Tracker and Context Timeline keep working; open the Work Log from the same machine via `http://127.0.0.1:<port>`.

### Reporting from agents: `sessiontrace log`

```bash
sessiontrace log start --title "Ship the parser" --project-path .   # prints {"taskID","eventID","store"}
sessiontrace log report --task-id <id> --summary "Parser handles nested quotes"
sessiontrace log archive --task-id <id>                            # done; archiving twice is a no-op
```

Common options: `--source <tool>`, `--session-id <id>`, `--project-path <path>`, `--timestamp <iso>`, `--event-id <uuid>` (idempotent retries), `--store <file>`. Titles are at most 120 characters and summaries at most 500. Run `sessiontrace log --help` for the full redaction rules.

| Exit | Meaning |
|------|---------|
| `0`  | Done (notes, such as redactions, go to stderr) |
| `1`  | The report log could not be written, is a symlink or not a regular file, is too large, or is owned by another user; also an empty `HOME` with no `--store` or `SESSIONTRACE_WORKLOG_FILE` (and, for `log init`, with no explicit path) and unbalanced `log init` markers |
| `2`  | Usage or validation error, or unknown task id |
| `3`  | Task already archived (`report` only) |
| `75` | The report log stayed locked for 5 seconds; retry |

**Agent setup (opt-in).** `sessiontrace log init` only prints the instructions an agent should follow (when to call `start`, `report`, `archive`, and never to include secrets, tokens, code, diffs, command output or customer data in a summary; titles and summaries are quoted with single quotes and must not contain a single quote, a backtick or `$(`). To install them: `sessiontrace log init --install-claude [--claude-md <path>]` upserts a marked block into `${CLAUDE_CONFIG_DIR:-~/.claude}/CLAUDE.md` (a `.bak` of the original is written once), `--install-cursor [--rules-dir <path>]` writes `sessiontrace-worklog.mdc` with `alwaysApply: true` into `~/.cursor/rules`, and `--uninstall` removes the block and the rule file. Install and uninstall touch only the targets you name (`--uninstall --claude-md <path>` leaves the Cursor rule alone and vice versa; with no path flag, both defaults). The block sits between a start and an end marker line; if the file has anything other than exactly one start followed by one end, the command exits 1 and changes nothing, so fix it by hand. Text outside the block is never altered. Blocks and rules written by older releases (under the `tokentracker-worklog` name) are still recognised: install upgrades them in place and uninstall removes them. Nothing is installed unless you ask.

### Recaps

A finished day (strictly before today) can show a one-sentence recap per project, written by an installed `claude` (`-p`, no session persistence, haiku by default) or `cursor-agent`. Only eligible titles (Claude `ai-title`, Cursor chat names and summaries, report titles) and your report summaries are sent to that CLI; first-prompt and fallback titles never are, and the result is accepted only if every number in it appears in the inputs. Recaps are cached (`worklog-recaps-v1.json` in the cache dir), at most 20 CLI runs start per server process per hour, and a failed run is cached for 6 hours. Opening a finished day (`day.json`) is what starts runs; `week.json` and `insights.json` only read the cache and never start one. A run starts only once the day is settled: while a request returns `partial` data the recap says "waiting for older history to finish loading" and nothing is queued (the page keeps polling), and while the background index is still working through older history the same wait applies for at most 120 seconds per day and project, after which a complete day is queued anyway. A day that stays partial (background indexing keeps failing) never gets a recap and shows its titles. The prompt carries the 30 most recently active items and the cache key covers all of them (and the project root, not its display name), so a new report refreshes the recap; recaps cached by an older version re-run once (within the 20 runs per hour). Each CLI run is a process group of its own that is killed as a whole on timeout, on abort, and when `serve` stops by Ctrl-C (SIGINT), SIGTERM, SIGHUP (closing the terminal), a normal exit, `process.exit`, an uncaught exception or an unhandled rejection, so no helper process of the CLI outlives it. Not covered: a `serve` killed with `SIGKILL`, and a helper that detaches itself with `setsid`; either can leave a process behind until it ends. Windows is not supported for recaps (only the direct CLI process is killed there). Output a helper writes after the CLI itself has exited is dropped (the run ends when the CLI does); this does not matter for `claude -p`, which prints its answer before it exits. After upgrading from an earlier version, recaps cached under the old key are regenerated only for days you open: the first 20 runs per hour start, the others show "hourly recap limit reached, reload later to retry" (the page does not poll for that), and Week shows "open the day to generate its recap" until each day has been opened, so a 90-day backlog takes about five hours of reloading. Without a CLI, or after a failure, the page shows the top task titles with a quiet "recap unavailable" label; reload the page later to retry.

### Configuration

| Variable | Description |
|----------|-------------|
| `SESSIONTRACE_WORKLOG_FILE` | Report log file (default: `<config dir>/worklog/events.jsonl`; `--store` overrides per call) |
| `SESSIONTRACE_RECAP_CLI` | `auto` (default), `claude`, `cursor-agent` or `off`; beats `worklog.recapCli` |
| `SESSIONTRACE_READ_PROJECT_FOLDERS` | `1` lets the Work Log and Craftflow look inside project folders (for `.git` and `.craftflow`), `0` forbids it; beats `projectFolders.read` (default off) |
| `SESSIONTRACE_LOG_SOURCE` | Default label for `--source` (else `claude`/`cursor` from the environment, else `unknown`) |
| `SESSIONTRACE_WORKLOG_BUDGET_MS` | How long one request may read not-yet-indexed history (default 3000; 0 = read nothing inline; `partial: true` in the response means refetch later) |
| `SESSIONTRACE_CACHE_DIR` | Directory of every cache: pricing, exchange rate, Cursor results, daily cache, summaries, calibration, work log index and recaps (default `~/.cache/sessiontrace`). Absolute or starting with `~/`; empty or blank means unset, anything else is refused. Caches that used to sit under `~/.cache/sessiontrace` are rebuilt once in this directory when you set it |
| `SESSIONTRACE_CONFIG_DIR` | Directory of the report log (`worklog/events.jsonl`), alerts, alert cooldowns and session tags (default `~/.config/sessiontrace`); same value rules. `config.json` does not move |

Override values are absolute, or `~` / `~/x` (expanded against `HOME`; a literal `~/x` used to resolve relative to the working directory). A relative value, or one with leading spaces, is refused with exit 1 naming the variable, never used relative to the working directory. The AI summaries cache (`summarize`) and the Cursor results cache follow `SESSIONTRACE_CACHE_DIR` as well: with the override set, old files under `~/.cache/sessiontrace` are ignored and rebuilt once in the new directory, so `summarize` may call the AI CLI again.

With an empty or relative `HOME` every command except `sessiontrace log` exits 1 with a message (`the home directory is empty or not an absolute path ...`) instead of writing under the working directory; set `HOME`. `sessiontrace log --store <file>` (or `SESSIONTRACE_WORKLOG_FILE`) keeps working; without either, `log` fails fast on an unusable `HOME` or an invalid `SESSIONTRACE_CONFIG_DIR` (exit 1, one plain line, nothing written). `hook-handler` (the Claude Code hook, which runs on every tool call) is never refused: a bad cache or config override does not stop it, and with an unusable `HOME` and no `SESSIONTRACE_TIMELINE_DIR` it skips capture quietly (exit 0, nothing written). If a cache directory cannot be written, the prices and exchange rate just fetched are still used for that run.

Keys in `~/.config/sessiontrace/config.json` (this file follows `HOME` and ignores `SESSIONTRACE_CONFIG_DIR`):

```json
{ "worklog": { "recapCli": "auto", "recapModel": "haiku", "excludePaths": ["/path/to/skip"] } }
```

`config.json` is read once, when `serve` first handles a Work Log request: **restart `serve` after editing it.** The Craftflow keys are described in [Craftflow](debugging.md#craftflow); they are read on every request instead.

### JSON endpoints

All are GET-only and loopback-only: `/api/worklog/status.json` (change stamp and per-source availability), `day.json?date=YYYY-MM-DD`, `week.json?start=YYYY-MM-DD` (Monday), `insights.json?range=7|30|90|all[&project=<key>]`. Each takes `hidden=<project key>` (repeatable). The payloads carry `partial`, `wallActiveMs` and `diagnostics`; `week.json` and `insights.json` also carry `hiddenCount`, and `week.json` day rows carry `recap` with the day's ready texts and up to 3 `titles`.
