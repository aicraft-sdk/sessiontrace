<h1 align="center">sessiontrace</h1>

<p align="center">Trace and debug your AI coding agent sessions: what they did, what they read, and what it cost.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sessiontrace"><img src="https://img.shields.io/npm/v/sessiontrace.svg" alt="npm version" /></a>
  <a href="https://github.com/aicraft-sdk/sessiontrace/releases"><img src="https://img.shields.io/github/v/release/aicraft-sdk/sessiontrace" alt="latest release" /></a>
  <a href="https://github.com/aicraft-sdk/sessiontrace/actions/workflows/ci.yml"><img src="https://github.com/aicraft-sdk/sessiontrace/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/aicraft-sdk/sessiontrace/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="node version" />
</p>

> sessiontrace (formerly TokenTracker) started as a fork of [codeburn](https://github.com/getagentseal/codeburn) by AgentSeal (MIT) and has since grown its own features: the `serve` web UI with Context Timeline and Work Log, Cursor hooks, `holdout`, `proxy` and more. It is not affiliated with AgentSeal.

<p align="center"><img src="https://raw.githubusercontent.com/aicraft-sdk/sessiontrace/main/docs/images/token-tracker.png" alt="The Token Tracker dashboard: cost, sessions, tokens, projects, models and tools" width="900" /></p>

sessiontrace reads the session files your coding agents already write to disk, so there is nothing to wrap and no API key to set up. Everything stays on your machine.

- **See what an agent did.** A timeline of every prompt, tool call, subagent and compaction in a session, and a Debug tab that lists failed tool calls and API errors.
- **See why it failed.** Retry loops, runaway sessions and errors are flagged, and you can compare two sessions side by side.
- **See what it cost.** Cost by task type, tool, model, MCP server and project, with a one-shot success rate per activity so you can tell where the agent nailed it first try and where it burned tokens on edit/test/fix retries.

Supports **Claude Code**, **Codex** (OpenAI), **Cursor**, **cursor-agent**, **OpenCode**, **Pi**, **[OMP](https://github.com/can1357/oh-my-pi)** (Oh My Pi) and **GitHub Copilot** through a provider plugin system. Use it from the terminal (interactive dashboard, CSV/JSON export), in the browser (`sessiontrace serve`), as a Mac menu bar app, or from your agent itself (`sessiontrace mcp`).

Pricing comes from LiteLLM, bundled with each release so it works offline (an opt-in daily refresh is available). An opt-in local logging proxy (`sessiontrace proxy`, see below) can capture real per-tool token sizes; it is off by default and never required.

## Try it in 60 seconds

```bash
npx sessiontrace status      # today, this week and this month, from your own sessions
npx sessiontrace serve       # dashboard at http://127.0.0.1:7878
```

No agent history yet, or want to look around without your own sessions? Generate a synthetic one (invented projects and numbers) in a throwaway home folder:

```bash
node scripts/demo-data.mjs /tmp/sessiontrace-demo        # from a clone of this repo
HOME=/tmp/sessiontrace-demo npx sessiontrace serve
```

The screenshots below were taken from exactly that data.

### Why did this session go wrong?

The Debug tab of a session shows context growth per call, which agent made each call, and every failed tool call. Here an agent re-ran the same failing test seven times in a row:

<p align="center"><img src="https://raw.githubusercontent.com/aicraft-sdk/sessiontrace/main/docs/images/session-debugger.png" alt="Session debugger: context per call, an agents lane with seven red tool errors, and the list of failed Bash calls" width="900" /></p>

### Where did the time go?

The Work Log turns the same sessions into a journal and timesheet: active time per day and project, and the tasks behind it.

<p align="center"><img src="https://raw.githubusercontent.com/aicraft-sdk/sessiontrace/main/docs/images/work-log.png" alt="Work Log week view with per-day session bars and time by project" width="900" /></p>

### What did it cost, and when?

The Token Tracker charts cost over time (daily or weekly, split by model, project or provider, with a cumulative line) next to your top sessions.

<p align="center"><img src="https://raw.githubusercontent.com/aicraft-sdk/sessiontrace/main/docs/images/cost-over-time.png" alt="Token Tracker cost over time: daily bars with a cumulative line, and the most expensive sessions" width="900" /></p>

### Nothing leaves your machine

Settings holds the only two optional network calls (a daily update check that sends nothing about you, and an opt-in price refresh), plus the alerts and project-folder switches.

<p align="center"><img src="https://raw.githubusercontent.com/aicraft-sdk/sessiontrace/main/docs/images/settings.png" alt="Settings page: updates, alerts, project folders, model prices" width="900" /></p>

## Install

### Mac app (no terminal needed)

Download the `.dmg` from the [latest release](https://github.com/aicraft-sdk/sessiontrace/releases/latest) and follow the [install guide](desktop/INSTALL.md): it lives in the menu bar, connects Claude Code and Cursor with one click, and opens the dashboard in a window. It bundles everything it needs (no Node.js install). The first launch needs one approval under System Settings → Privacy & Security → **Open Anyway**, because the app is not signed with an Apple Developer ID yet.

### Command line

From npm:

```bash
npm install -g sessiontrace
```

Or run without installing:

```bash
npx sessiontrace
```

Or from a GitHub release, without the npm registry: download `sessiontrace-<version>.tgz` from the [latest release](https://github.com/aicraft-sdk/sessiontrace/releases/latest), then

```bash
npm install -g ./sessiontrace-<version>.tgz
```

### Updating

```bash
sessiontrace update          # installs the newest version (global npm installs), or prints the command to run
sessiontrace update --check  # only reports your version and the latest one
```

The `serve` dashboard shows your version under the logo, with a badge when a newer one is out, and has a **Settings** tab with **Check Now** and **Update**. Update runs `npm install -g sessiontrace@<version>` when sessiontrace was installed with global npm into a folder you can write to; for pnpm, npx, `sudo` installs or anything else it shows the command to run instead. Restart `serve` afterwards.

The update check asks the npm registry for the latest version number, at most once a day and only while the dashboard is open (and when you run `sessiontrace update`). It never runs from hooks or any other command, and sends nothing about you or your sessions. Turn it off in the Settings tab (`updates.check: false` in `~/.config/sessiontrace/config.json`) or with `SESSIONTRACE_NO_UPDATE_CHECK=1`. The Mac app updates itself, engine included, from its menu bar menu.

### Coming from TokenTracker

sessiontrace is the new name of `@ai-craft/tokentracker`. The `tokentracker` command still works (it is an alias), and hooks installed by `tokentracker init-hooks` keep working.

From 0.5, the data folders carry the new name too. The first sessiontrace command you run (or the Mac app's first start) moves `~/.config/tokentracker/` to `~/.config/sessiontrace/` and `~/.cache/tokentracker/` to `~/.cache/sessiontrace/`, and leaves a link at each old path, so an older copy still finds them. If the move cannot happen, the old folder stays in use, and `sessiontrace doctor` says so. Environment variables are now `SESSIONTRACE_*`. The old `TOKENTRACKER_*` names still work, and when both are set, the `SESSIONTRACE_` one wins.

### Requirements

- Node.js 22+
- Claude Code (`~/.claude/projects/`), Codex (`~/.codex/sessions/`), Cursor, OpenCode, Pi (`~/.pi/agent/sessions/`), OMP (`~/.omp/agent/sessions/`), and/or GitHub Copilot (`~/.copilot/session-state/`)
- For Cursor/OpenCode support: Node 22+ with the built-in `node:sqlite` module (nothing to install)

## Usage

```bash
sessiontrace                        # interactive dashboard (default: 7 days)
sessiontrace today                  # today's usage
sessiontrace month                  # this month's usage
sessiontrace report -p 30days       # rolling 30-day window
sessiontrace report -p all          # every recorded session
sessiontrace report --from 2026-04-01 --to 2026-04-10  # exact date range
sessiontrace report --format json   # full dashboard data as JSON
sessiontrace report --refresh 60    # auto-refresh every 60s (default: 30s)
sessiontrace status                 # compact one-liner (today + month)
sessiontrace status --format json
sessiontrace export                 # CSV with today, 7 days, 30 days
sessiontrace export -f json         # JSON export
sessiontrace optimize               # find waste, get copy-paste fixes
sessiontrace optimize -p week       # scope the scan to last 7 days
sessiontrace optimize --settings         # show recommended settings.json changes + projected savings
sessiontrace optimize --apply-settings   # write them (backs up to settings.json.bak first)
sessiontrace yield                  # track productive vs reverted/abandoned spend (experimental)
sessiontrace yield -p 30days        # yield analysis for last 30 days
sessiontrace top                    # live session monitor (active agents, burn rate, ctx%)
sessiontrace top --json             # JSON snapshot of active sessions
sessiontrace top --ports            # include live PortsPanel in the TUI
sessiontrace context                # show context usage breakdown (ring + category tray)
sessiontrace context --watch        # re-run every 5s; exits 2 if context was critical (≥90%)
sessiontrace context --watch 10     # re-run every 10s
sessiontrace context --json         # one-shot JSON output
sessiontrace context --statusline   # single-line gauge for a Claude Code statusLine command
sessiontrace proxy                  # opt-in local proxy: capture real per-tool token sizes
sessiontrace proxy --port 8080      # listen on a specific port (default 7979)
sessiontrace ports                  # list orphan processes on non-privileged TCP ports
sessiontrace ports --json           # machine-readable port list
sessiontrace mcp                    # MCP server on stdio: agents ask about their own sessions
```

Arrow keys switch between Today / 7 Days / 30 Days / Month / All Time. Press `q` to quit, `1` `2` `3` `4` `5` as shortcuts, `c` to open model comparison. The dashboard auto-refreshes every 30 seconds by default (`--refresh 0` to disable). The dashboard also shows average cost per session and the five most expensive sessions across all projects.

### JSON output

`report`, `today`, and `month` support `--format json` to output the full dashboard data as structured JSON to stdout:

```bash
sessiontrace report --format json             # 7-day JSON report
sessiontrace today --format json              # today's data as JSON
sessiontrace month --format json              # this month as JSON
sessiontrace report -p 30days --format json   # 30-day window
```

The JSON includes all dashboard panels: overview (cost, calls, sessions, cache hit %), daily breakdown, projects (with `avgCostPerSession`), models with token counts, activities with one-shot rates, core tools, MCP servers, and shell commands. Pipe to `jq` for filtering:

```bash
sessiontrace report --format json | jq '.projects'
sessiontrace today --format json | jq '.overview.cost'
```

For the lighter `status --format json` (today + month totals only) or file-based exports (`export -f json`), see above.

## Providers

sessiontrace auto-detects which AI coding tools you use. If multiple providers have session data on disk, press `p` in the dashboard to toggle between them.

```bash
sessiontrace report                      # all providers combined (default)
sessiontrace report --provider claude    # Claude Code only
sessiontrace report --provider codex     # Codex only
sessiontrace report --provider cursor    # Cursor only
sessiontrace report --provider cursor-agent  # cursor-agent CLI only
sessiontrace report --provider opencode  # OpenCode only
sessiontrace report --provider pi        # Pi only
sessiontrace report --provider copilot   # GitHub Copilot only
sessiontrace report --provider omp        # OMP only
sessiontrace today --provider codex      # Codex today
sessiontrace export --provider claude    # export Claude data only
```

The `--provider` flag works on all commands: `report`, `today`, `month`, `status`, `export`.

### Project filtering

Filter results by project name (case-insensitive substring match). Both flags are repeatable:

```bash
sessiontrace report --project myapp                  # show only projects matching "myapp"
sessiontrace report --exclude myapp                  # show everything except "myapp"
sessiontrace report --exclude myapp --exclude tests  # exclude multiple projects
sessiontrace month --project api --project web       # include multiple projects
sessiontrace export --project inventory              # export only "inventory" project data
```

The `--project` and `--exclude` flags work on all commands and can be combined with `--provider`.

### Date range filtering

Beyond the preset periods, specify an exact window with `--from` and `--to` (`YYYY-MM-DD`, local time):

```bash
sessiontrace report --from 2026-04-01 --to 2026-04-10   # explicit window
sessiontrace report --from 2026-04-01                    # this date through today
sessiontrace report --to 2026-04-10                      # earliest data through this date
sessiontrace report --from 2026-04-01 --to 2026-04-10 --format json
```

Either flag alone is valid. Inverted or malformed dates exit with a clear error. In the TUI, the custom range sets the initial load only -- pressing `1`-`5` switches back to predefined periods.

### Supported providers

| Provider | Data location | Status |
|----------|--------------|--------|
| Claude Code | `~/.claude/projects/` | Supported |
| Claude Desktop | `~/Library/Application Support/Claude/local-agent-mode-sessions/` | Supported |
| Codex (OpenAI) | `~/.codex/sessions/` | Supported |
| Cursor | `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` | Supported |
| OpenCode | `~/.local/share/opencode/` (SQLite) | Supported |
| Pi | `~/.pi/agent/sessions/` | Supported |
| OMP | `~/.omp/agent/sessions/` | Supported |
| GitHub Copilot | `~/.copilot/session-state/` | Supported (output tokens only) |
| Amp | -- | Planned (provider plugin system) |

Codex tool names are normalized to match Claude's conventions (`exec_command` shows as `Bash`, `read_file` as `Read`, etc.) so the activity classifier and tool breakdown work across providers.

Cursor reads token usage from its local SQLite database. Since Cursor's "Auto" mode hides the actual model used, and Auto and Cursor's included models (Composer, Grok) draw from your plan's weekly pool, they are priced at Cursor's own overage rate (Auto as Composer 2.5) and labeled "Auto (est.)" in the dashboard. Other models are priced at their list price, which is what Cursor bills for them. These costs, and Cursor replies without exact token counts, are marked as estimates everywhere costs appear: see [Estimated costs](#estimated-costs). The Cursor view shows a **Languages** panel (extracted from code blocks) instead of Core Tools/Shell/MCP panels, since Cursor does not log individual tool calls. First run on a large Cursor database may take up to a minute; results are cached and subsequent runs are instant.

GitHub Copilot only logs output tokens in its session state, so Copilot cost rows sit below actual API cost. The model is tracked via `session.model_change` events; messages before the first model change are skipped to avoid silent misattribution.

### Adding a provider

The provider plugin system makes adding a new provider a single file. Each provider implements session discovery, JSONL parsing, tool normalization, and model display names. See `src/providers/codex.ts` for an example.

### Estimated costs

Some costs are estimates rather than exact figures, and sessiontrace marks them with **≈**:

- **Cursor in Auto mode, and Cursor's included models (Composer, Grok):** they use your plan's weekly pool, which sessiontrace can't see, so they are priced at Cursor's overage rate (Auto as Composer 2.5). Usage inside the pool costs you nothing extra.
- **Cursor replies without token counts:** current Cursor builds often record none. The input is taken from Cursor's context meter or the prompt text, and the output from the reply text (4 characters per token).
- **cursor-agent:** its transcripts carry no token counts at all, so every figure is estimated from text.

A total that includes any estimated calls shows **≈** before the amount and says how much of it is estimated. This applies to the Token Tracker in `serve` (hover the amount for the details), the terminal dashboard, `status`, the Mac app's menu bar, and the MCP tools (`estimatedUSD`). JSON reports carry `estimatedCost` next to every `cost` (overview, daily, projects, models, top sessions), and CSV exports have an `Estimated` column. Exact costs are still API list prices, not what a subscription plan bills.

## Model aliases

If you see `$0.00` for some models, the model name reported by your provider doesn't match any entry in the LiteLLM pricing data. This commonly happens when using a proxy that rewrites model names.

Map any model name to a canonical one:

```bash
sessiontrace model-alias "my-proxy-model" "claude-opus-4-6"   # add alias
sessiontrace model-alias --list                                # show configured aliases
sessiontrace model-alias --remove "my-proxy-model"             # remove alias
```

Aliases are stored in `~/.config/sessiontrace/config.json` and applied at runtime before pricing lookup. The target name can be anything in the [LiteLLM model list](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) or a canonical name from the fallback table (e.g. `claude-sonnet-4-6`, `claude-opus-4-5`, `gpt-4o`).

Built-in aliases ship for known proxy model name variants (such as `anthropic--claude-4.6-opus`). User-configured aliases take precedence over built-ins.

## Theme

Change the dashboard color theme:

```bash
sessiontrace theme                  # show current theme
sessiontrace theme default          # set theme to default
sessiontrace theme --list           # list available themes
```

Theme is stored in `~/.config/sessiontrace/config.json`.

## Currency

By default, costs are shown in USD. To display in a different currency:

```bash
sessiontrace currency GBP          # set to British Pounds
sessiontrace currency AUD          # set to Australian Dollars
sessiontrace currency JPY          # set to Japanese Yen
sessiontrace currency              # show current setting
sessiontrace currency --reset      # back to USD
```

Any [ISO 4217 currency code](https://en.wikipedia.org/wiki/ISO_4217#List_of_ISO_4217_currency_codes) is supported (162 currencies). Exchange rates are fetched from [Frankfurter](https://www.frankfurter.app/) (European Central Bank data, free, no API key) and cached for 24 hours at `~/.cache/sessiontrace/`. Config is stored at `~/.config/sessiontrace/config.json`.

The currency setting applies everywhere: dashboard, status bar, menu bar widget, CSV/JSON exports, and JSON API output.

The menu bar widget includes a currency picker with 17 common currencies. For any currency not listed, use the CLI command above.

## Plans (subscription tracking)

If you're on Claude Pro, Claude Max, or Cursor Pro, set your plan so the dashboard shows subscription-relative usage:

```bash
sessiontrace plan set claude-max                                  # $200/month
sessiontrace plan set claude-pro                                  # $20/month
sessiontrace plan set cursor-pro                                  # $20/month
sessiontrace plan set custom --monthly-usd 150 --provider claude # custom
sessiontrace plan set none                                        # disable plan view
sessiontrace plan                                                 # show current
sessiontrace plan reset                                           # remove plan config
```

The progress bar shows API-equivalent cost vs subscription price. Presets use publicly stated plan prices (as of April 2026); they do not model exact token allowances, because vendors do not publish precise consumer-plan limits.

## What it tracks

**13 task categories** classified from tool usage patterns and user message keywords. No LLM calls, fully deterministic.

| Category | What triggers it |
|---|---|
| Coding | Edit, Write tools |
| Debugging | Error/fix keywords + tool usage |
| Feature Dev | "add", "create", "implement" keywords |
| Refactoring | "refactor", "rename", "simplify" |
| Testing | pytest, vitest, jest in Bash |
| Exploration | Read, Grep, WebSearch without edits |
| Planning | EnterPlanMode, TaskCreate tools |
| Delegation | Agent tool spawns |
| Git Ops | git push/commit/merge in Bash |
| Build/Deploy | npm build, docker, pm2 |
| Brainstorming | "brainstorm", "what if", "design" |
| Conversation | No tools, pure text exchange |
| General | Skill tool, uncategorized |

**Breakdowns**: daily cost chart, per-project, per-model (Opus/Sonnet/Haiku/GPT-5/GPT-4o/Gemini), per-activity with one-shot rate, core tools, shell commands, MCP servers.

**One-shot rate**: For categories that involve code edits, sessiontrace detects edit/test/fix retry cycles (Edit -> Bash -> Edit patterns). The 1-shot column shows the percentage of edit turns that succeeded without retries. Coding at 90% means the AI got it right first try 9 out of 10 times.

**Pricing**: [LiteLLM](https://github.com/BerriAI/litellm)'s model prices, bundled with each release (`src/pricing-snapshot.ts`, refreshed by the release workflow), so nothing is downloaded by default. `sessiontrace pricing` shows which list is in use; `sessiontrace pricing refresh` downloads the current list once, and `sessiontrace pricing auto on` (or the Settings tab, or `SESSIONTRACE_PRICING_REFRESH=1`) downloads it at most once a day into `~/.cache/sessiontrace/`. A downloaded list is used while it is newer than the bundled one. Handles input, output, cache write, cache read, and web search costs. Fast mode multiplier for Claude. Hardcoded fallbacks for all Claude and GPT-5 models to prevent fuzzy matching mispricing.

## Reading the dashboard

sessiontrace surfaces the data, you read the story. A few patterns worth knowing:

| Signal you see | What it might mean |
|---|---|
| Cache hit < 80% | System prompt or context isn't stable, or caching not enabled |
| Lots of `Read` calls per session | Agent re-reading same files, missing context |
| Low 1-shot rate (Coding 30%) | Agent struggling with edits, retry loops |
| Opus 4.6 dominating cost on small turns | Overpowered model for simple tasks |
| `dispatch_agent` / `task` heavy | Sub-agent fan-out, expected or excessive |
| No MCP usage shown | Either you don't use MCP servers, or your config is broken |
| Bash dominated by `git status`, `ls` | Agent exploring instead of executing |
| Conversation category dominant | Agent talking instead of doing |

These are starting points, not verdicts. A 60% cache hit on a single experimental session is fine. A persistent 60% cache hit across weeks of work is a config issue.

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

`config.json` is read once, when `serve` first handles a Work Log request: **restart `serve` after editing it.** The Craftflow keys are described in [Craftflow](#craftflow); they are read on every request instead.

### JSON endpoints

All are GET-only and loopback-only: `/api/worklog/status.json` (change stamp and per-source availability), `day.json?date=YYYY-MM-DD`, `week.json?start=YYYY-MM-DD` (Monday), `insights.json?range=7|30|90|all[&project=<key>]`. Each takes `hidden=<project key>` (repeatable). The payloads carry `partial`, `wallActiveMs` and `diagnostics`; `week.json` and `insights.json` also carry `hiddenCount`, and `week.json` day rows carry `recap` with the day's ready texts and up to 3 `titles`.

## Claude Code session capture

Claude Code usage is read from its transcripts (`~/.claude/projects/`) with no setup. To also capture each session live for the Context Timeline, install Claude Code hooks:

```bash
sessiontrace init-hooks                    # ~/.claude/settings.json (all projects)
sessiontrace init-hooks --scope project    # ./.claude/settings.json (this project only)
```

The hooks cover `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure` (the only event Claude Code sends for a tool call that failed, shown as an errored call with its error text and duration) and `Stop`, plus the events that help debug a session: `SubagentStart` and `SubagentStop` (subagent lanes, with the agent type and its last message), `PreCompact` and `PostCompact` (manual or auto compaction, and the summary), `Notification` (permission waits, idle prompts, usage-limit resumes), `StopFailure` (a turn that ended on an API error such as `rate_limit` or `server_error`, with the error details) and `SessionEnd` (with its reason). Every hook runs with `async: true`, so Claude Code never waits for capture, except `Stop`, `StopFailure` and `SessionEnd`: those come at the end of a turn or session, and `claude -p` stops async hooks that are still running when it exits. Rerun `init-hooks` after upgrading to add the new events and turn async on for hooks installed earlier. Running `init-hooks` again adds only what is missing, and `sessiontrace init-hooks --uninstall` removes them; both recognise hooks written under either name (`sessiontrace` or `tokentracker`). `sessiontrace doctor` checks that every event is wired and that the program and the `cli.js` each hook runs still exist (a hook installed through `npx` points into the npx cache, which npm can prune: install globally, or rerun `init-hooks`, if doctor reports it).

## Cursor session capture

Cursor cost and usage are read from Cursor's own database with no setup. To also follow Cursor agent sessions live in the Context Timeline (each prompt, shell command, MCP call and file edit), install Cursor hooks:

```bash
sessiontrace init-hooks --provider cursor                    # ~/.cursor/hooks.json (all projects)
sessiontrace init-hooks --provider cursor --scope project    # ./.cursor/hooks.json (this project only)
```

Restart Cursor so it loads the hooks, then run `sessiontrace serve`: each Cursor conversation shows up as a `cursor-<conversation id>` session. Remove the hooks with `sessiontrace init-hooks --provider cursor --uninstall` (add `--scope project` for a project install). Install and uninstall only touch sessiontrace's own entries, and also remove the entries an older version wrote by mistake into `.cursor/settings.json`.

- Only observe-only hooks are installed: `sessionStart`, `beforeSubmitPrompt`, `afterShellExecution`, `afterMCPExecution`, `afterFileEdit`, `postToolUseFailure` (tool calls that failed, timed out or were denied), `afterAgentResponse` (the agent's reply), `subagentStop` (subagent type, status, summary and duration), `preCompact` (trigger and context window size), `stop` (with its status; an errored loop is shown as an API-error stop) and `sessionEnd` (reason and duration). Hooks that approve or deny an action (shell, MCP, file reads, subagent start) are never installed, so Cursor's own approval prompts are unchanged.
- The hook never blocks Cursor: `beforeSubmitPrompt` answers `{"continue":true}` before doing anything else, every capture error is ignored (exit 0), and each entry has a 5 second `timeout` (Cursor has no async hooks, so this caps how long a stuck capture could hold the agent). Rerun `init-hooks --provider cursor` after upgrading to add the new events.
- What is stored, in the same local timeline store as Claude Code events: the prompt text, the agent's replies, shell commands with their output and duration, MCP tool names with input and result, tool failures with their error message, subagent summaries, and the path and edit count of edited files (not the edit contents). Long fields are cut at 4 KB. Your Cursor account email, model and Cursor version are never stored.
- The default hook command is `"<node>" "<path to cli.js>"` with both paths quoted; pass `--command sessiontrace` to use the short form when `sessiontrace` is on your `PATH`.
- `--git-exclude` (with `--scope project`, Claude Code or Cursor) keeps the project hooks file out of git in this clone only, so it is never committed.

### Claude Code on the web

Run `npx -y sessiontrace export-cloud` inside the cloud session to write the session to `sessiontrace-export/`, then `sessiontrace import <folder>` on your machine. The session gets a "cloud" badge. Details: [docs/claude-web-sessions.md](docs/claude-web-sessions.md).

### Cursor cloud agents

Cloud agents only load the repository's `.cursor/hooks.json`, never `~/.cursor/hooks.json`, and send MCP calls through `postToolUse`. Run `sessiontrace init-hooks --provider cursor --cloud --command sessiontrace` in the environment's start command: it writes the checkout's hooks file with the cloud event set and keeps it out of git, so nothing is committed. Setup, port forwarding and limits: [docs/cursor-cloud-agents.md](docs/cursor-cloud-agents.md).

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
- **Session data.** Live status, stop reasons and API errors come from the hooks (`sessiontrace init-hooks`, see below); without them, Claude Code sessions still show from their transcripts, and costs from every provider's own data. Costs are USD at API list prices. The part of a cost that is an estimate (see [Estimated costs](#estimated-costs)) comes back as `estimatedUSD` with a note; while Cursor's database is still being read in the background, answers say that too instead of waiting for it.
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

**Where it looks.** In this order: `SESSIONTRACE_CRAFTFLOW_ROOTS` (colon-separated folders), else `craftflowMetrics.scanRoots` in `~/.config/sessiontrace/config.json`, else, when *Look inside project folders* is on (see [Work Log](#work-log)), the projects the Work Log saw in the last 90 days that contain `.craftflow/state/workflows`. The env variable beats the config key. Roots you name are scanned whatever that setting says.

**What it skips.** `SESSIONTRACE_CRAFTFLOW_EXCLUDE` (colon-separated absolute paths) or, when that variable is not defined, `craftflowMetrics.exclude`. When the variable is defined it replaces the config list entirely, and an empty value means no excludes. Entries are matched by path spelling and also by file identity, so a symlink, a different case or the macOS firmlink spelling (`/System/Volumes/Data/...`) of an excluded folder is skipped too. Excluded folders are never entered; non-absolute entries are ignored with one warning on stderr.

```json
{ "craftflowMetrics": { "scanRoots": ["/path/to/projects"], "exclude": ["/path/to/projects/private-one"] } }
```

Unlike the Work Log keys, `craftflowMetrics` is read on every request, so an edit shows up without restarting `serve` (the answer is memoized for 60 seconds).

**Limits.** One scan visits at most 20,000 folders, reads at most 256 MiB of workflow files and stops after 60 seconds; when a limit is hit the response says so in `diagnostics.truncated`. Answers are cached for 60 seconds and served stale-while-revalidate (a stale answer is served for up to 300 seconds while a fresh scan runs; a scan that hangs is abandoned after 120 seconds).

**Loopback only.** `GET /api/craftflow-metrics.json` (optional `path=` project prefix) answers only requests whose `Host` is `127.0.0.1`, `localhost` or `[::1]`; any other `Host` gets 403.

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
| `SESSIONTRACE_WORKLOG_FILE` | Work Log report log file (see [Work Log](#work-log)) |
| `SESSIONTRACE_RECAP_CLI` | Work Log recap CLI: `auto`, `claude`, `cursor-agent` or `off` |
| `SESSIONTRACE_LOG_SOURCE` | Default `--source` label of `sessiontrace log` |
| `SESSIONTRACE_PROJECT_DIR` | Default project of `sessiontrace mcp` when the client does not set `CLAUDE_PROJECT_DIR` (see [MCP server](#mcp-server-agents-ask-about-their-sessions)) |
| `SESSIONTRACE_CRAFTFLOW_ROOTS` | Craftflow view scan roots, colon-separated; beats config `craftflowMetrics.scanRoots` (see [Craftflow](#craftflow)) |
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

## License

MIT. See [LICENSE](LICENSE).

## Contributing

```bash
pnpm install
pnpm run build       # dist/: cli.js, cursor-worker.js, index.js, types/
pnpm run typecheck
pnpm test
node dist/cli.js     # run the local build
```

Every user-facing change gets a changeset (`pnpm changeset`). Releases are cut from `main`: `pnpm changeset version` bumps the version and the CHANGELOG, and merging that bump tags `vX.Y.Z`, creates the GitHub release with the package tarball and publishes to npm.

## Credits

Created and maintained by [David de la Cruz](https://www.daviddelacruz.dev/) ([@david-delacruz](https://github.com/david-delacruz)), under [aicraft-sdk](https://github.com/aicraft-sdk).


Forked from [codeburn](https://github.com/getagentseal/codeburn) by [AgentSeal](https://agentseal.org) (MIT). Inspired by [ccusage](https://github.com/ryoppippi/ccusage) and [CodexBar](https://github.com/nicklama/codexbar). Pricing data from [LiteLLM](https://github.com/BerriAI/litellm). Exchange rates from [Frankfurter](https://www.frankfurter.app/).
