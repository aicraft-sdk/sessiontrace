# Usage and reports

_Part of the [sessiontrace docs](../README.md#documentation)._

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

## Spend by git branch

```bash
sessiontrace branches                 # this month, per project and branch
sessiontrace branches -p week --project api --format json
```

Each row shows cost, calls, sessions and the PRs the agent worked on (`gh pr create` counts as opened; `gh pr view|checkout|merge|...` and `/pull/N` links give PR numbers). A session that switches branches contributes each turn's cost to the branch it was on, so the rows add up, but the session count must not be summed across rows. Claude Code writes the branch on every transcript line; other providers do not, so their spend is listed as "no branch recorded" rather than guessed. A `≈` marks a branch that includes estimated costs. PR numbers come from the commands the agent ran, not from GitHub, so a failed command still counts.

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
