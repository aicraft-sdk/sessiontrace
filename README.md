<h1 align="center">sessiontrace</h1>

<p align="center">Trace and debug your AI coding agent sessions: what they did, what they read, and what it cost.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sessiontrace"><img src="https://img.shields.io/npm/v/sessiontrace.svg" alt="npm version" /></a>
  <a href="https://github.com/aicraft-sdk/sessiontrace/releases"><img src="https://img.shields.io/github/v/release/aicraft-sdk/sessiontrace" alt="latest release" /></a>
  <a href="https://github.com/aicraft-sdk/sessiontrace/actions/workflows/ci.yml"><img src="https://github.com/aicraft-sdk/sessiontrace/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/aicraft-sdk/sessiontrace/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg" alt="node version" />
</p>


<p align="center"><img src="https://raw.githubusercontent.com/aicraft-sdk/sessiontrace/main/docs/images/token-tracker.png" alt="The Token Tracker dashboard: cost, sessions, tokens, projects, models and tools" width="900" /></p>

sessiontrace reads the session files your coding agents already write to disk, so there is nothing to wrap and no API key to set up. Everything stays on your machine.

- **See what an agent did.** A timeline of every prompt, tool call, subagent and compaction in a session, and a Debug tab that lists failed tool calls and API errors.
- **See why it failed.** Retry loops, runaway sessions and errors are flagged, and you can compare two sessions side by side.
- **See what it cost.** Cost by task type, tool, model, MCP server and project, with a one-shot success rate per activity so you can tell where the agent nailed it first try and where it burned tokens on edit/test/fix retries.

Supports **Claude Code**, **Codex** (OpenAI), **Cursor**, **cursor-agent**, **OpenCode**, **Pi**, **[OMP](https://github.com/can1357/oh-my-pi)** (Oh My Pi) and **GitHub Copilot** through a provider plugin system. Use it from the terminal (interactive dashboard, CSV/JSON export), in the browser (`sessiontrace serve`), as a Mac menu bar app, or from your agent itself (`sessiontrace mcp`).

Pricing comes from LiteLLM, bundled with each release so it works offline (an opt-in daily refresh is available).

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

**Mac app (no terminal needed).** Download the `.dmg` from the [latest release](https://github.com/aicraft-sdk/sessiontrace/releases/latest) and follow the [install guide](desktop/INSTALL.md): it lives in the menu bar, connects Claude Code and Cursor with one click, and opens the dashboard in a window. It bundles everything it needs (no Node.js install). The first launch needs one approval under System Settings → Privacy & Security → **Open Anyway**, because the app is not signed with an Apple Developer ID yet.

**Command line** (Node.js 22+):

```bash
npm install -g sessiontrace     # or run without installing: npx sessiontrace
```

No npm? Download `sessiontrace-<version>.tgz` from the [latest release](https://github.com/aicraft-sdk/sessiontrace/releases/latest) and run `npm install -g ./sessiontrace-<version>.tgz`. Update with `sessiontrace update`. See [Updating and migrating](docs/install.md) (also for coming from TokenTracker).

## Everyday commands

```bash
sessiontrace                      # interactive terminal dashboard
sessiontrace status               # today, week and month in one line
sessiontrace serve                # browser dashboard
sessiontrace top                  # live session monitor
sessiontrace optimize             # find wasted tokens, with copy-paste fixes
sessiontrace compare              # compare two models or sessions
sessiontrace branches             # spend per git branch and PR
sessiontrace export -f json       # CSV or JSON export
sessiontrace mcp                  # let your agent ask about its own sessions
```

Add `--provider claude|codex|cursor|...`, `--project <name>` or a date range to any report. More in [Usage and reports](docs/usage.md).

## Supported providers

Claude Code, Claude Desktop, Codex, Cursor and cursor-agent, OpenCode, Pi, OMP and GitHub Copilot. Data locations, caveats and how costs are estimated are in [Usage and reports](docs/usage.md#supported-providers).

## Documentation

| Topic | Guide |
|---|---|
| Reports, filters, JSON, currency, themes, plans, model aliases, estimated costs | [Usage and reports](docs/usage.md) |
| Optimize, holdout, compare, live monitor, context gauge, proxy, ports, yield | [Analysis tools](docs/analysis.md) |
| Journal, timesheet and recaps (`sessiontrace log`) | [Work Log](docs/work-log.md) |
| Hooks for Claude Code and Cursor, Claude on the web, Cursor cloud | [Session capture](docs/session-capture.md) |
| Session debugger, alerts, MCP server, large histories, workflows, Craftflow | [Debugging, alerts and MCP](docs/debugging.md) |
| Update, TokenTracker migration, requirements | [Updating and migrating](docs/install.md) |
| How each provider is read, environment variables, source layout | [Reference](docs/reference.md) |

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

Inspired by [ccusage](https://github.com/ryoppippi/ccusage) and [CodexBar](https://github.com/nicklama/codexbar). Pricing data from [LiteLLM](https://github.com/BerriAI/litellm). Exchange rates from [Frankfurter](https://www.frankfurter.app/).
