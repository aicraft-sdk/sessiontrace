# Changelog

## 0.4.0

### Minor Changes

- Cursor cloud agents. Cloud agents only load the repository's `.cursor/hooks.json` (never `~/.cursor/hooks.json`), never send `sessionStart` or `afterMCPExecution`, and report MCP calls as `postToolUse` with `MCP:<tool>`. Setup guide: `docs/cursor-cloud-agents.md`.

  - `init-hooks --provider cursor --cloud` writes the project hooks file with the cloud event set (`postToolUse` limited to MCP tools by the matcher `^MCP:` in place of `afterMCPExecution`) and keeps the file out of git. Switching between the local and cloud sets removes sessiontrace's entries from the other set, so an MCP call is never recorded twice.
  - `init-hooks --git-exclude` (with `--scope project`, Claude Code or Cursor) keeps the hooks file out of git in this clone only: an untracked file is added to `.git/info/exclude`, a tracked one is marked skip-worktree. Running it again changes nothing.
  - `hook-handler --provider cursor --event postToolUse` records MCP calls as `mcp__cursor__<tool>` with input and duration. A redacted output (HTTP MCP servers) is not stored, and the call is marked as an error when Cursor says so. Other tools are ignored, since their own hooks already record them.
  - A Cursor session shows as live capture from its first event, instead of as historical until its first stop.

- 61bf6c8: Cursor usage on current Cursor builds. They write zero token counts per message and leave `conversationId` empty, so Cursor showed almost no usage. Now (ported from upstream codeburn's approach, inside sessiontrace's worker and cache):

  - Input comes from Cursor's context meter (`composerData` `promptTokenBreakdown.totalUsedTokens`, else `contextTokensUsed`), once per conversation at its start; without a meter, from the prompt text. Reply output is estimated from the reply text (4 characters per token). Real counts, when a conversation has them, are used as before and nothing is estimated. Estimated calls carry `costIsEstimated`.
  - Each conversation is attributed to its workspace folder as a project (named like Claude Code's project directories), and a subagent conversation counts in the one that spawned it.
  - A call is keyed by its database row, so counts Cursor rewrites after streaming are not counted twice.
  - Cursor's model names (`claude-4.5-sonnet`, `claude-4.5-sonnet-thinking`) are priced as the matching Claude model.
  - The Cursor results cache (v5) and the daily cache (v4) are rebuilt once, so past days pick up these and the Claude cost fixes.

### Patch Changes

- 61bf6c8: Session tracking fixes found by an end-to-end check with Claude Code 2.1 transcripts and hook payloads and Cursor hook payloads:

  - `init-hooks` recognises hooks installed under the `sessiontrace` name, so running it twice no longer duplicates every hook and `--uninstall` removes them. It also installs `UserPromptSubmit` and `PostToolUseFailure` (failed tool calls, with error text and duration).
  - `doctor` checks only sessiontrace's own hooks, finds `node` on PATH, and reports a hook whose `cli.js` is gone.
  - Claude Code costs and counts: tools on later lines of a streamed response are no longer lost, API error messages are not model calls, 1-hour cache writes are priced at 2x input, and subagent transcripts count in their parent session.
  - Context Timeline: failed tool calls are marked as errors and named, compactions appear as `SessionStart (compact)`, and prompts sent with an image or attachment are shown.
  - Cursor: calls are grouped by the conversation id from the row key when Cursor leaves `conversationId` empty (current builds), instead of all landing in `unknown`.

## 0.3.0

### Minor Changes

- TokenTracker is now **sessiontrace**, with its own repository (aicraft-sdk/sessiontrace) and the npm name `sessiontrace` (it was `@ai-craft/tokentracker`). The `tokentracker` command remains as an alias, and settings, caches, `TOKENTRACKER_*` variables and installed hooks are unchanged.

  The package now also works as a library: `import { computeContextUsage, getModelCosts, calculateCost, summarizeUsageLedger } from 'sessiontrace'` loads `index.js` with type declarations (before, `exports` pointed at an `index.js` the package did not contain). The npm tarball no longer ships an internal planning doc or the unused upstream images, and the README credits codeburn by AgentSeal, the project it was forked from.

- Live Cursor session capture now works. `tokentracker init-hooks --provider cursor` (or the Cursor card on the `serve` Setup page) installs observe-only hooks into Cursor's real hooks file, `~/.cursor/hooks.json` (or `./.cursor/hooks.json` with `--scope project`), and `hook-handler --provider cursor` records Cursor prompts, shell commands, MCP calls, file edits and stops, so each Cursor conversation appears as a `cursor-…` session in `tokentracker serve`. Before this, Cursor hooks were written in Claude's format to `.cursor/settings.json`, which Cursor never reads, and the installed command was rejected, so no Cursor event was ever captured. Install and uninstall also remove those old entries from `.cursor/settings.json`. The hook never blocks Cursor: `beforeSubmitPrompt` always answers `{"continue":true}` and capture errors are ignored. Your Cursor account email is never stored.

  Also fixed: `init-hooks --uninstall` (Claude Code) did not recognise hooks installed with the default `node …/cli.js` command, so uninstall did nothing and running `init-hooks` again added a second copy of every hook. The README install line now uses the real package name, `@ai-craft/tokentracker`.

- Export `getModelCosts`, `calculateCost`, `FALLBACK_PRICING`, and the `ModelCosts` type from the package's public barrel. These were previously internal-only (used via relative imports within tokentracker's own providers/parser/alerts modules). No behavior change — additive export only. Unblocks `@ai-craft/evals`'s cost accounting (`cost.ts`), which needs these primitives without duplicating tokentracker's pricing table.
- Work Log views (Today/Yesterday/Week/Insights) in `tokentracker serve`, `tokentracker log` report CLI (with opt-in `log init` agent setup), and CLI-generated day recaps. A Craftflow workflow metrics view (`#/craftflow`, `/api/craftflow-metrics.json`) with configurable scan roots and excludes (`TOKENTRACKER_CRAFTFLOW_ROOTS`, `TOKENTRACKER_CRAFTFLOW_EXCLUDE`, config `craftflowMetrics`) replaces the standalone metrics dashboard.

  Token Tracker no longer blocks `tokentracker serve` on large Cursor databases: the Cursor parse runs in a worker thread (`cursor-worker.js`, shipped next to `cli.js`) with key-range reads, a UTC-day cache window, cached empty results and stale-while-revalidate, so the server stays responsive and a failed Cursor parse shows as a Cursor diagnostic instead of a hang. Cursor `agentKv` blobs are no longer turned into usage (they carry no timestamp).

### Patch Changes

- Every tokentracker cache and config path now goes through one resolver (`TOKENTRACKER_CACHE_DIR` / `TOKENTRACKER_CONFIG_DIR`, absolute or `~/`; empty means unset, a relative value is refused). Pricing and the exchange rate now honour `TOKENTRACKER_CACHE_DIR` and keep the fetched values when the cache cannot be written. With an empty or relative `HOME` every command except `tokentracker log` and `hook-handler` exits 1 with a clear message instead of writing under the working directory (`hook-handler`, which runs on every Claude Code tool call, skips capture quietly and exits 0). A relative or space-prefixed override is now refused (exit 1, naming the variable), and a literal `~/x` value now expands to your home directory instead of resolving relative to the working directory. The AI summaries cache and the Cursor results cache now follow `TOKENTRACKER_CACHE_DIR` too: with the override set, old files under `~/.cache/tokentracker` are ignored and rebuilt once in the new directory (`summarize` may call the AI CLI again).

  The Cursor results cache (`cursor-results.json`, now version 4) is keyed by a stat of `state.vscdb` and its `-wal` file, so new Cursor usage that is still only in the WAL (and a cached empty result) is picked up on the next refresh instead of staying hidden until Cursor checkpoints. It keeps up to 8 periods per database, so switching periods does not re-parse while the database is unchanged; while Cursor is open the page re-parses in the background, so a new Cursor row can take up to about three 60-second intervals plus the queued parse time to show (typically about two minutes). The fingerprint also uses ctime, inode and device, the file is created readable by you only, and stale temp files from a crash are removed. The file may grow to 128 MiB, so a heavy user's 6-month and month windows no longer evict each other. An older cache file is ignored and rebuilt once.

  Work Log recaps are queued only for a settled day: while a request returns partial data the recap says it is waiting for older history and nothing starts (while the background index is still working, a project-day waits at most 120 seconds, then a complete day is queued), and week and insights never start one. The recap cache key now covers every input (not only the first 30 after a 120-character clip) plus the project root, and the prompt keeps the 30 most recently active items, so a new report refreshes the recap; recaps cached by an older version re-run once for each day you open (at most 20 runs per hour; the rest say to reload later). Each recap CLI run is a process group of its own that is killed as a whole on timeout, abort, Ctrl-C, closing the terminal (SIGHUP), SIGTERM and any exit that runs exit handlers, so no helper process of `claude` or `cursor-agent` is left running (macOS and Linux; a `serve` killed with SIGKILL, or a helper that detaches itself, can still leave one until it ends; Windows is not supported for recaps).

- `tokentracker serve` no longer runs out of memory (exit 134 after about 30 s) or stalls on a large history. `/api/sessions.json` now builds its list from per-file aggregates of the Claude transcripts and the live-capture store, one file at a time, cached in memory by file path, mtime, size and inode (cold scan of 4.6 GB plus 1.8 GB: about 35 s at about 215 MB RSS; warm: about 0.4 s; concurrent calls share one scan). Dedupe stays global (a live-capture event removes its transcript twin under any session), so the list matches the old load-everything result. `/api/timeline.json` and `/events.json` now return the last 24 hours by default; pass `?all=1` for everything, `?since=` and `?until=` (ISO 8601) for a window, or `?session=` for one session at any age. Only one timeline scan runs at a time and its slot is held until the response has been fully sent (a client that stops reading is cut off after 30 s of no write progress, up to about twice that for a very large body, measured about 66 s; a long scan is not cut off); up to 4 more wait up to 3 s, then get `503 {"code":"timeline_busy"}`. A response over 128 MiB answers `503 {"code":"timeline_too_large"}` and any other failure a generic 500 JSON, never a crash (this includes opening the very largest session via `?session=`). Files that cannot be read are skipped and the answer carries `X-Timeline-Partial: 1`; sessions already cached from an unreadable folder stay in the list, and a live file or transcript that fails to read once keeps its previous data and is retried on the next call. An unknown `?session=` id is remembered only while the transcript and live-capture files are unchanged, so a session created a moment later is found at once.

  `tokentracker today|month|billing` (press `t` for the timeline) and `tokentracker top` no longer load the whole capture history: the dashboard timeline reads the last 24 hours through the same scanner and shows a one-line notice when a read is too large, partial or fails (it ran out of memory before), and `top` (including `--json` and live mode) streams only live-capture files modified in the last 24 hours, cached per file so a refresh re-reads only what changed (it peaked near 3.7 GB before). Still unbounded, documented as known gaps: `tokentracker reindex` (about 3 GB peak) and the all-time usage parser, reached by `/api/tracker.json?period=all`, `/api/tracker-sessions.json?period=all` and the `/api/tracker-session.json` fallback to all-time for an unknown id (about 1.1-1.9 GB serve RSS, up to about 2.35 GB under 6 concurrent heavy requests, never crashed). A spec now fails if any other source file calls `readEvents(` or `synthesizeClaudeTimeline(`.

  The per-file cache is bounded (50,000 transcripts; live-capture entries are exempt and have their own 50,000-file backstop) and stays correct at the bound: evicting never loses a live file's dedupe keys, so a long-lived `serve` always equals a fresh scan. A store a little over the cap re-reads only the overflow per call (least recently used leave first, nothing used in the current scan is evicted) instead of every file. Above the live-file cap (`maxLiveEntries`, default 50,000) every live file and every transcript is re-read each call until they fit again (correct but slow).

## 0.2.0

### Minor Changes

- 1f6675e: Add `tokentracker holdout`: a measured (not just estimated) before/after comparison of real token
  usage, split at a boundary timestamp (defaulting to the last `optimize --apply-settings` run, or
  an explicit `--since <ISO timestamp>`). Reports the measured delta with a 95% confidence interval
  via a hand-implemented Welch's t-test (zero new runtime dependencies), alongside — never
  replacing — the existing `optimize` point-estimate report. Explicitly labeled a retrospective
  natural-experiment comparison, not a randomized controlled holdout. Purely additive: `optimize/`,
  `proxy/`, and `compare*`'s existing estimate-generation logic is untouched; the only non-`holdout/`
  touch point is a small, well-scoped addition to `commands/optimize.ts`'s existing
  `--apply-settings` success path — a new `recordOptimizeBoundaryOnApply` helper plus its
  best-effort call and stdout confirmation/warning, so it never changes that command's exit code.
- bb5f64a: Add a live context-usage statusline gauge: `tokentracker context --statusline` prints a single-line, threshold-colored gauge (e.g. `⬛ 62% · 124.0K/200.0K`) suitable for wiring as a Claude Code `statusLine` command, and the menubar JSON payload (`tokentracker status --format menubar-json`) now carries a `context` field (`percentFull`, `total`, `modelContext`, `level`) populated from the existing `computeContextUsage()` engine.
- bb5f64a: Add `tokentracker proxy`: a local, OX-hardened logging proxy that forwards requests to the real Anthropic API, captures each request body, computes real per-tool/segment token sizes, prints a ranked markdown table, and writes calibration overrides to the gitignored `~/.cache/tokentracker/` cache (never the repo — captured request bodies contain real prompts and are treated as secrets). New `src/proxy/*` modules: `analyze.ts` (pure capture→ranking logic), `server.ts` (the hardened HTTP proxy — header-injection guard, hop-by-hop header stripping, bounded timeouts, bounded request-body size, generic fail-closed error responses with no `err`/`process.env` leakage), `security.ts`, `calibration.ts`.

  Also extracts the token-sizing constants (`CHARS_PER_TOKEN`, `SYSTEM_BASE_TOKENS`, `TOOL_TOKENS_OVERHEAD`, `mcpToolsPerServer`, `builtInToolCount`) that `context-usage.ts` and `context-budget.ts` previously duplicated (and had drifted) into a single shared `src/token-constants.ts`. Reconciles two prior inconsistencies: the `modelContext` default (`context-usage.ts` used 200_000, `context-budget.ts` used 1_000_000 — 200_000 is now the single default, matching every other call site in the package) and the skills-token-sizing divergence (`context-budget.ts`'s flat `SKILL_FRONTMATTER_TOKENS=80` estimate is replaced with the same full-SKILL.md-content counting `context-usage.ts` already used, which better matches what actually loads into context). `token-constants.ts` loads a captured `tokentracker proxy` calibration file when present in the cache and falls back to the hardcoded defaults when absent.

- bb5f64a: Add a `settings.json` bloat advisor to `optimize`: `WasteFinding`s now carry an optional `alternativeFix` (or, for the new bundled-skills finding, a direct `fix`) of `{ type: 'settings-json', patch, savingsTokens }` — ghost skills map to `skillOverrides: { "<name>": "off" }`, unused MCP servers map to `permissions.deny: ["mcp__<server>__*"]`, and a new `detectUnusedBundledSkills` detector recommends `disableBundledSkills: true` when every Skill-tool invocation in the scanned period resolved to a custom skill in `~/.claude/skills/` (no evidence any of Anthropic's bundled skills/workflows were used). New pure module `optimize/settings-advisor.ts` (`buildSettingsRecommendations`) ranks these patches by projected token savings and guards against ever recommending denial of a tool explicitly present in the user's current `permissions.allow`, downgrading a deliberate non-`"off"` `skillOverrides` entry, or overriding an explicit `disableBundledSkills: false` opt-out. New `optimize/settings-writer.ts` mirrors `commands/init-hooks.ts`'s safe read-merge-write pattern for `~/.claude/settings.json` — deep-merges (arrays unioned, objects merged key-by-key), never clobbers unrelated keys, and backs up to `settings.json.bak` before writing. `tokentracker optimize` gains `--settings` (print the recommended diff + savings) and `--apply-settings` (write it). Also closes a data-race: the HTTP `/api/hooks/install` and `/api/hooks/uninstall` endpoints (`timeline/server-hooks.ts`) now serialize their settings.json read-mutate-write through the same cross-process lock as `--apply-settings` and `init-hooks`, so a browser-triggered hook install/uninstall can no longer silently race — and lose changes to, or be lost to — a concurrent `optimize --apply-settings` or `tokentracker init-hooks` run.

  **Scope closure vs. the original plan (`docs/plans/2026-08-04-context-economy-build-plan.md`, Thread A):** researched Claude Code's real settings.json schema before implementing anything further. `detectGhostAgents`/`detectGhostCommands` intentionally still have **no** settings-json `alternativeFix` — confirmed against both the official Claude Code settings docs and the aihero.dev article that inspired this advisor that no per-custom-agent suppression key exists (no `agentOverrides` analogous to `skillOverrides`); inventing one would silently write a key Claude Code doesn't understand. For custom commands specifically, this is **not yet verified live** — official docs suggest custom commands were merged into the skill system, so `skillOverrides` may govern them too, but this is unconfirmed and deferred to a future pass; no `commandOverrides` (or `skillOverrides`-based) alternative is implemented here. Disclosed inline in `waste.ts`. Also **not implemented**: "unused built-in tools → `permissions.deny`". The mechanism is real (a bare built-in tool name in `permissions.deny` drops its definition from context), but a correct implementation needs both an accurate, version-tracked list of Claude Code's current built-in tool names and a curated "never suggest denying" allowlist for core tools (`Read`/`Write`/`Edit`/`Bash`/`Task`/`Skill`, at minimum) — getting either wrong is a correctness/safety risk, not just a gap. Disclosed inline in `waste.ts` rather than guessed.

  **Remediation round 6:** fixed a CRITICAL false-positive — `detectUnusedBundledSkills`'s custom/bundled classifier followed symlinks (via `existsSync`), so Anthropic's own bundled skills (e.g. `harden`, `optimize`), which are commonly vendored into `~/.claude/skills/` as symlinks by marketplace tooling, were misclassified as "custom," making the advisor wrongly recommend `disableBundledSkills: true` while a bundled skill was actively in use. Added `listCustomSkillDirs` (`_shared.ts`), an `lstatSync`-based, non-symlink-following variant used only by this detector. Also hardened the evidence bar: a single Skill-tool call is no longer sufficient to justify an all-or-nothing, catalogue-wide `disableBundledSkills` recommendation — now requires Skill activity spanning at least 2 distinct sessions.

### Patch Changes

- bb5f64a: Add `ContextGate` to `@ai-craft/agent-loop`: a structural twin of `BudgetGate` that tracks context-window percent-full instead of USD spend. `recordUsage()` accumulates input/output/cache tokens, `percentFull()` divides by `modelContext` (default 200_000), and `check()` returns `{ action: 'continue' | 'compact' | 'halt' }` using `@ai-craft/tokentracker`'s own `CONTEXT_WARN_THRESHOLD` (0.70) / `CONTEXT_CRITICAL_THRESHOLD` (0.90) — no duplicated threshold constants. New `compactMessages()` folds older conversation turns into a synopsis via a caller-injected LLM call (mirroring `createMemoryConsolidateTool`'s shape), keeping the last N turns verbatim and compressing oversized tool outputs via the existing `compressOutput` truncation primitive; no-ops when too few older turns exist to bother folding. `runLoop` now wires `ContextGate` next to the existing `BudgetGate`: it records usage after every turn, injects one compaction step via an optional `opts.compactor` when the warn threshold is crossed, and yields `{ type: 'halt', reason: 'context' }` at the critical threshold — opt-in, no behavior change for callers that don't supply `opts.modelContext`/`opts.compactor`. `@ai-craft/tokentracker` now re-exports `CONTEXT_WARN_THRESHOLD`/`CONTEXT_CRITICAL_THRESHOLD` from its package root (previously only reachable from the internal `context-usage.ts` module).

## Unreleased

### Added

- **`tokentracker ports` command.** Detects orphan processes listening on non-privileged TCP ports (>1024) via `lsof`. `tokentracker ports` prints a table of PID, port, command, and working directory. `--json` outputs a machine-readable array. The `tt top` TUI gained a `--ports` flag that adds a live PortsPanel updating alongside the session list. Gracefully degrades on Windows and when `lsof` is unavailable or times out (5s).

- **Context saturation warnings and `--watch` mode on `tt context`.** `CONTEXT_WARN_THRESHOLD=0.70` and `CONTEXT_CRITICAL_THRESHOLD=0.90` are now exported from `src/context-usage.ts` and used by both `tt context` and `tt top`. The context command now renders yellow ANSI output at ≥70% and red at ≥90%. `--watch [seconds]` (default 5s) re-runs the command on an interval; exits with code `2` if context crossed the critical threshold at any point during the session. `--json` ignores `--watch` and always exits `0`.

- **`tokentracker top` live session monitor.** Ink TUI showing active AI agent sessions with columns STATUS, PROJECT, MODEL, INPUT, OUTPUT, COST, BURN/hr, and CTX%. Refreshes every 3 seconds when any session is live, every 15 seconds otherwise (adaptive). `--once` renders one snapshot and exits. `--json` emits a machine-readable snapshot to stdout. `--provider` filters to a single provider. `--refresh` overrides the adaptive interval. Burn rate computed over a 30-minute rolling window; a session is "live" when it received a token event within the last 10 minutes.

- **`tokentracker theme` command.** View or set the dashboard color theme. `tokentracker theme` shows the current theme, `tokentracker theme default` sets it, and `tokentracker theme --list` lists available themes. Theme is persisted in `~/.config/tokentracker/config.json`. Color constants extracted into `src/dashboard/theme.ts` (`DEFAULT_THEME`, `getTheme()`, `THEMES`, `ThemeName`) so themes can be extended without touching the dashboard layout.

## 0.1.0

### Minor Changes

- a055e0f: Planner `chat()` usage now flows through `BudgetGate`, emitted as `LoopEvent.usage` with `phase: 'planner'`, and appended to the JSONL ledger with optional `phase`. Execute-stream slices use `phase: 'execute'` (including subagents). Exported `PlanResult` from `plan()`.

  Tokentracker adds `tokentracker usage-ledger` (`--file`, `--json`) plus `usage-ledger.ts` helpers to parse and summarize the same ledger format.

- 47cb07c: Initial migration of standalone tokentracker CLI into the @ai-craft monorepo as a publishable package.

## 0.9.1 - 2026-04-25

### Added

- **`tokentracker yield` command.** Correlates AI sessions with git history to categorize spend by outcome: **productive** (code shipped to main), **reverted** (commits later undone), or **abandoned** (work that never committed). Shows percentage breakdown so you know not just what you spent, but what happened to it. Accepts `--today`, `--week`, `--month` flags.

## 0.9.0 - 2026-04-24

### Added (CLI)

- **Claude Max 5x plan preset.** `tokentracker plan claude-max-5x` sets a $100/month budget for heavy Claude Code users.

### Fixed (CLI)

- **Cursor provider failed on newer versions.** Cursor 0.50+ stores session data in `agentKv:blob:*` entries instead of `bubbleId:*`. Added fallback parser that extracts usage from the new format.
- **Cursor-agent provider missed Composer 2 sessions.** Composer 2 stores transcripts in `agent-transcripts/<UUID>/<UUID>.jsonl` subdirectories instead of `.txt` files. Now scans both formats. Fixes #142.
- **Codex showed wrong model names.** Model info is now extracted from `turn_context` entries, showing exact names like "GPT-5.4" instead of generic "GPT-5".
- **Codex edit detection showed 0 edit turns.** Codex records file modifications as `patch_apply_end` events, not tool calls. Now tracks these events to enable one-shot rate and retry metrics.
- **Compare chart bar colors didn't match legend.** Non-winning model bars were grayed out despite the legend showing both colors. Bars now always display their assigned colors.

### Fixed (macOS menubar)

- **Menubar icon invisible on macOS Tahoe (26.x).** Status item failed to render on macOS 26.4+ due to window server registration timing. Fixed by starting as regular app, activating, then switching to accessory mode after setup. Fixes #146.
- **High CPU usage (~14%).** Removed duplicate refresh timer, increased LaunchAgent interval to 30s, added 5-second debounce on wake events.

## 0.8.9 - 2026-04-22

### Fixed

- **Menubar showed stale prices.** The "all providers" query used `end: now` while per-provider queries used `end: endOfDay`, causing sessions timestamped after the capture moment to be excluded from totals. Now uses `periodInfo.range` consistently across all queries.

### Changed (macOS menubar)

- **Variable-width status item is now the default.** The menubar pill hugs the rendered text in both compact and default modes instead of reserving a fixed 130pt slot.

## 0.8.8 - 2026-04-22

### Fixed (CLI)

- **OOM crash on large session files.** `scanJsonlFile` and `parseSessionFile` loaded entire files into memory via `readViaStream` (which defeated its own streaming by joining all lines back into one string). Switched both to the existing `readSessionLines` async generator that yields one line at a time. Contributed by @maucher (#132).

### Added (macOS menubar)

- **Compact mode.** Opt-in tighter menubar display: no decimals, variable width that hugs the text. Enable with `defaults write TokenTrackerMenubar TokenTrackerMenubarCompact -bool true`. Default off.

### Fixed (macOS menubar, shipped alongside via mac-v0.8.8)

- **Plan tab never loaded on Claude Code 2.1.x.** Keychain credential lookup filtered on `kSecAttrAccount == "default"`, but Claude Code writes the macOS login username. Removed the hardcoded allowlist; the service name is sufficient to scope the query.
- **Four keychain prompts on debug builds.** Collapsed two-phase keychain enumeration into a single `SecItemCopyMatching` call.
- **App Nap override not sticking.** The `beginActivity` token was immediately overridden by AppKit. Now disables `automaticTerminationSupport` and `suddenTermination` at the process level.

## 0.8.7 - 2026-04-21

### Added

- **MiniMax-M2.7 and MiniMax-M2.7-highspeed pricing.** Added to `FALLBACK_PRICING` plus display names so MiniMax sessions show up with the right cost and readable labels when users route MiniMax through providers like OpenCode. Rates verified against MiniMax's live paygo pricing: base model $0.3/M input, $1.2/M output; highspeed $0.6/M input, $2.4/M output; cache read $0.06/M, cache write $0.375/M on both.
- **OMP provider (Oh My Pi).** Auto-discovers sessions at `~/.omp/agent/sessions/*.jsonl` and tracks them alongside Pi. Shares Pi's JSONL parser via a `providerName` parameter, so OMP rows keep their own `omp:` dedup prefix and never cross-dedupe with Pi on a shared `conversationId` namespace. `tokentracker report --provider omp` filters to OMP only; the default combined view includes both. Contributed by @cgrossde (#59).
- **`tokentracker model-alias` command.** Maps any provider-emitted model name to a canonical pricing name so cost rows no longer read `$0.00` when a proxy rewrites names. Aliases persist in `~/.config/tokentracker/config.json` under `modelAliases`. Usage: `tokentracker model-alias <from> <to>` to set, `--list` to view, `--remove <from>` to clear. User aliases resolve before the built-in list. Contributed by @cgrossde (#59).
- **Built-in aliases for Anthropic-compatible proxy format.** `anthropic--claude-4.6-opus`, `anthropic--claude-4.6-sonnet`, `anthropic--claude-4.5-opus`, `anthropic--claude-4.5-sonnet`, and `anthropic--claude-4.5-haiku` now resolve to canonical Claude names and price correctly with no user configuration. `getCanonicalName` also strips `provider/` prefixes before alias resolution so double-wrapped forms like `anthropic/anthropic--claude-4.6-opus` work the same way. Contributed by @cgrossde (#59).

### Fixed (CLI)

- **Prototype pollution in alias resolution.** A model literally named `__proto__` leaked `Object.prototype` through the `??` fallback chain in `resolveAlias`, which then crashed `canonical.startsWith` downstream. The resolver now uses `Object.hasOwn` checks for both user and built-in alias maps. Caught by the existing prototype-pollution test suite during the #59 merge.

### Fixed (macOS menubar, shipped alongside via mac-v0.8.7)

- **Menubar label froze in the background and only refreshed when you clicked the icon.** Three independent causes fixed:
  - `prefetchAll` on launch spawned four concurrent `tokentracker` subprocesses that competed with the main refresh loop for disk and parser time. Removed; period tabs now fetch lazily on first click.
  - `NSStatusItem` sometimes deferred the status bar paint for an accessory app, so `attributedTitle` updates hit memory but not the screen until the popover opened. Explicit `needsDisplay` + `display()` after each update forces the paint.
  - **The real root cause:** macOS App Nap / Automatic Termination was suspending the app whenever the icon sat idle in the background, stretching the 15-second refresh Task's sleep indefinitely. Holding a `ProcessInfo.beginActivity` token for the life of the app opts out. Confirmed via `log show`: `_kLSApplicationWouldBeTerminatedByTALKey` now stays at 0.
- Subprocess `QualityOfService` lifted to `.userInitiated` so `tokentracker` runs at terminal speed when spawned from the menubar.

### Skipped

- 0.8.6 was never published to npm. The version was briefly planned and then skipped to align CLI and macOS menubar versioning at 0.8.7.

### Notes

- If you are on 0.8.5 and do not use MiniMax, Oh My Pi, or a proxy that rewrites model names to the `anthropic--claude-X.Y-tier` format, CLI behavior is unchanged and you can safely stay on 0.8.5.
- macOS menubar users on `mac-v0.8.6` or earlier should update: the refresh loop only ticks reliably from `mac-v0.8.7` onward. The in-app update pill surfaces within 2 days, or quit and re-run `npx tokentracker menubar` to pull immediately.

## 0.8.5 - 2026-04-21

### Fixed

- **Stale Today totals after 0.8.2.** The persistent source cache introduced in 0.8.2 caused Today's cost to under-report and sometimes drop between polls during active Claude Code sessions. The cache keyed entries on `(mtime, size)` fingerprints that diverged from Claude's append-mostly JSONL model, producing empty or partial entries that were served on subsequent polls. Reverted the cache rewrite to the v0.8.1 full-reparse path for Claude sessions. Both the menubar and `tokentracker status` now return consistent, monotonically-increasing Today totals.
- **Menubar and terminal status disagreed on Today.** A turn that straddled midnight (user message in one day, response in the next) was bucketed by user timestamp in one code path and by assistant timestamp in another, producing different Today values in the two surfaces. Both paths now count a turn on the day its first assistant call ran.
- **Kept from 0.8.2-0.8.4:** subscription plan tracking, pricing accuracy and CSV injection hardening, cursor-agent provider, menubar prefetch and timezone alignment. Only the cache rewrite and its follow-up patches were reverted.

### Removed

- `--no-cache` flag on `report`, `today`, `month`, `status`, `export`, `optimize`, and `compare`. The flag existed to bypass the persistent source cache which no longer exists. If your scripts pass `--no-cache`, drop it; the parse runs fresh every time now.

### Notes

- 0.8.2, 0.8.3, and 0.8.4 on npm contain the buggy cache. Upgrade with `npm i -g tokentracker@latest` or `npm i -g tokentracker@0.8.5`.
- This release uses a full reparse on every invocation, matching v0.8.1 behavior. On large corpora (5,000+ session files) expect 3 to 10 seconds per invocation. An incremental refresh design that preserves correctness is planned for a follow-up release.

## 0.8.0 - 2026-04-19

### Added

- **`tokentracker compare` command.** Side-by-side model comparison across any two models in your session data. Interactive model picker, period switching, and provider filtering.
- **Compare view in dashboard.** Press `c` in the TUI to enter compare mode. Arrow keys switch periods, `b` to return.
- **Performance metrics.** One-shot rate, retry rate, and self-correction detection per model. Self-corrections are detected by scanning JSONL transcripts for tool error followed by retry patterns.
- **Efficiency metrics.** Cost per call, cost per edit turn, output tokens per call, and cache hit rate.
- **Per-category one-shot rates.** Breaks down one-shot success by task category (Coding, Debugging, Feature Dev, etc.) for each model.
- **Working style comparison.** Delegation rate, planning rate (TaskCreate, TaskUpdate, TodoWrite), average tools per turn, and fast mode usage.
- **TUI auto-refresh enabled by default.** Dashboard now refreshes every 30 seconds out of the box. Pass `--refresh 0` to disable. Closes #107.
- **36 comparison tests.** Full coverage for metric computation, category breakdown, working style, self-correction scanning, and planning tool detection. Total suite: 274 tests.

### Fixed

- **Planning rate showed ~0% in model comparison.** Only counted `EnterPlanMode` (rarely used) instead of all planning tools (TaskCreate, TaskUpdate, TodoWrite, EnterPlanMode, ExitPlanMode). Now detects planning at the turn level across all five tool types.
- **Menubar "All" tab showed stale data.** Three-layer caching (300s in-memory TTL, daily disk cache, 60s parser cache) prevented tab switches from showing fresh numbers. Cache TTL reduced from 300s to 30s, tab switches always fetch fresh data, background refresh interval reduced from 60s to 15s.

## 0.7.4 - 2026-04-19

### Added

- **`tokentracker report --from/--to`.** Filter sessions to an exact `YYYY-MM-DD` date range (local time). Either flag alone is valid: `--from` alone runs from the given date through end-of-today, `--to` alone runs from the earliest data through the given date. Inverted ranges or malformed dates exit with a clear error. In the TUI, pressing `1`-`5` still switches to the predefined periods. Credit: @lfl1337 (PR #80).
- **`avgCostPerSession` in reports.** JSON `projects[]` entries gain an `avgCostPerSession` field and `export -f csv` adds an `Avg/Session (USD)` column to `projects.csv`. Column order in `projects.csv` is now `Project, Cost, Avg/Session, Share, API Calls, Sessions` -- scripts parsing by column position should read by header instead. Credit: @lfl1337 (PR #80).
- **Menubar auto-update checker.** Background check every 2 days against GitHub Releases. When a newer menubar build is available, an "Update" pill appears in the popover header. One click downloads, replaces, and relaunches the app automatically.
- **Smart agent tab visibility.** The provider tab strip hides when fewer than two providers have spend, reducing clutter for single-tool users.

### Fixed

- **Stale daily cache caused wrong menubar costs.** The daily cache never recomputed yesterday once written, so a mid-day CLI run would freeze partial cost data permanently. The "All" provider view relied on this cache, showing wildly incorrect numbers while per-provider tabs (which parse fresh) were correct. Yesterday is now evicted and recomputed on every run.
- **UTC date bucketing instead of local timezone.** Timestamps in session files are UTC ISO strings. Several code paths extracted the date via `.slice(0, 10)` (UTC date) while date range filtering used local-time boundaries. Turns between UTC midnight and local midnight were attributed to the wrong day -- the menubar showed lower today cost than the TUI. All date bucketing now uses local time consistently.
- **OpenCode SQLite ESM loader.** `node:sqlite` is now loaded correctly in ESM runtime. Credit: @aaronflorey (PR #104).
- **Menubar trend tooltip per-provider views.** Tooltip now shows the correct cost when a specific provider tab is selected.
- **Menubar (today, all) cache freshness.** The cache entry powering the menubar title and tab labels is now kept fresh independently of the selected period/provider.
- **Agent tab strip restored.** All detected providers are shown again after a regression hid them.
- **Plan pane button cleanup.** Removed the broken "Connect Claude" button that opened a useless terminal session. The Plan pane now shows only a "Retry" button.

## 0.7.3 - 2026-04-18

### Changed

- **Dropped `better-sqlite3` in favor of Node's built-in `node:sqlite`.** Removes the deprecated `prebuild-install` transitive dependency that npm warned about on every install (issue #75, credit @primeminister). End-user install is now 40 packages down from 167 and shows zero deprecation notices. The experimental-SQLite warning Node 22/23 normally prints on module load is silenced for this specific warning; other warnings pass through unchanged.
- **Minimum Node version raised to 22.** Node 20 reached EOL on 2026-04-30; `node:sqlite` lives in 22+. Users on older Node get a clear upgrade message when a SQLite-backed provider (Cursor, OpenCode) is loaded.

## 0.7.2 - 2026-04-17

### Added

- **Native macOS menubar app.** Swift + SwiftUI app under `mac/` replaces the SwiftBar plugin. Agent tabs, Today/7/30/Month/All period switcher, Trend/Forecast/Pulse/Stats/Plan insights, activity and model breakdowns, optimize findings, CSV/JSON export, instant currency switching, live 60s refresh.
- **`tokentracker menubar`.** One-command install: downloads the latest `.app` from GitHub Releases, strips Gatekeeper quarantine, drops it into `~/Applications`, and launches it. `--force` reinstalls in place.
- **`status --format menubar-json`.** Structured payload consumed by the native menubar app. Current-period totals, per-activity and per-model breakdowns, provider costs, optimize findings, and 365-day history.
- **Release workflow.** `.github/workflows/release-menubar.yml` builds a universal `.app` bundle and zip on `mac-v*` tag push.

### Changed

- **`tokentracker export -f csv`** now writes a folder of one-table-per-file CSVs (`summary`, `daily`, `activity`, `models`, `projects`, `sessions`, `tools`, `shell-commands`) plus a `README.txt` index. Each file opens cleanly as a single table in any spreadsheet.
- **`tokentracker export -f json`** upgraded to schema `tokentracker.export.v2` with currency metadata.

### Fixed

- **`tokentracker status` terminal Today/Month** now buckets by local date instead of UTC, so spend shows correctly during the window between local midnight and UTC midnight.
- **FX rate validation.** Frankfurter responses are checked to be finite and within `[0.0001, 1_000_000]` before they affect displayed costs.

### Removed

- **SwiftBar plugin.** `src/menubar.ts`, `tokentracker install-menubar`, `tokentracker uninstall-menubar`, and `status --format menubar` are gone. The native Swift app is the single menubar surface.

### Security

- **`tokentracker export -o` guard.** Writes a `.tokentracker-export` marker into every folder it creates and refuses to reuse non-marked directories or overwrite existing files, so a typo like `-o ~/.ssh/id_ed25519` cannot delete a sensitive file.

## 0.7.1 - 2026-04-17

### Security

- **External security audit closed.** 1 HIGH, 2 MEDIUM, and 1 LOW finding fixed. Threat model: a compromised third-party AI CLI with write access to `~/.claude/projects/` dropping malicious session JSONL.
- **Prototype pollution blocked.** Breakdown maps in `parser.ts` (model, tool, MCP, bash) now use `Object.create(null)` so attacker-controlled keys like `__proto__` create own properties instead of mutating `Object.prototype`. Credit: @lfl1337 (PR #67).
- **Bounded session-file reads.** New `src/fs-utils.ts` helper caps reads at 128 MB and switches to stream-based parsing above 8 MB. Applied to 13 reachable read sites across parser, Codex, Copilot, Pi, context-budget, and optimize. Credit: @lfl1337 (PR #67).
- **Menubar label sanitizer.** SwiftBar directive-separator (`|`) and ANSI escape injection via crafted model or category names is now prevented by an allowlist (`[A-Za-z0-9 ._/-]`) plus 14-character truncation. Credit: @lfl1337 (PR #67).

### Added

- **`--verbose` flag.** Global CLI option that prints warnings to stderr on skipped (oversize) or failed session-file reads. Silent by default. Credit: @lfl1337 (PR #67).
- **11 new security tests.** `tests/security/prototype-pollution.test.ts`, `tests/security/menubar-injection.test.ts`, `tests/fs-utils.test.ts`. Total suite: 209 tests.

## 0.7.0 - 2026-04-16

### Added

- **`tokentracker optimize` command.** Scans your sessions and your `~/.claude/`
  setup for 11 common waste patterns and hands back exact copy-paste fixes.
  Detection-only, never writes to user files. Supports `--period` (today,
  week, 30days, month, all) and `--provider` (all, claude, codex, cursor).
- **Setup health grade (A-F).** Urgency-weighted rollup of all findings, with
  impact scored against observed waste so the most expensive issues rank
  first. High findings penalise more, medium less, low least.
- **Trend tracking.** Repeat runs classify each finding as new, improving,
  or resolved against a 48-hour recent window, so fixed issues disappear
  instead of lingering as noise.
- **11 detectors:** files Claude re-reads across sessions, low Read:Edit
  ratio, projects missing `.claudeignore`, uncapped `BASH_MAX_OUTPUT_LENGTH`,
  unused MCP servers, ghost agents, ghost skills, ghost slash commands,
  bloated `CLAUDE.md` files (with `@-import` expansion counted), cache
  creation overhead, and junk directory reads.
- **Copy-paste fixes.** Each finding comes with a ready-to-paste remedy: a
  `CLAUDE.md` line, a `.claudeignore` template, an environment variable, or
  a `mv` command to archive unused items.
- **In-TUI optimize view.** Press `o` in the dashboard when the status bar
  shows a finding count, `b` to return. Same engine as the standalone
  command, scoped to the current period and provider.
- **Per-project context budget column.** By Project panel now shows the
  estimated per-session context overhead for each project (system prompt +
  tools + `CLAUDE.md` + skills).
- **34 filesystem-mocking tests.** Tmpdir fixtures with `os.homedir` mocked
  via `vi.mock` cover the detector surface end to end. Total suite: 198
  tests across 13 files.

### Performance

- **mtime pre-filter + parallel reads + 60s result cache** cut a cold scan
  from 12-17s to 6-7s on a 10k-session history.

## 0.6.1 - 2026-04-16

### Added

- **JSON output on `report`, `today`, `month`.** `--format json` writes the
  full dashboard (overview, daily, projects, models, activities, tools, MCP
  servers, shell commands, top sessions) to stdout. Contributed by @mallek.
- **Project filters.** `--project <name>` and `--exclude <name>` on all
  commands (`report`, `today`, `month`, `status`, `export`). Case-insensitive
  substring match against project name and path. Both flags are repeatable.
  Contributed by @mallek.
- **claude-opus-4-7 model mapping and pricing.** Displays as `Opus 4.7` with
  the same Opus pricing as 4.6 and a 6x fast multiplier. Contributed by @mallek.
- **Unit tests for `filterProjectsByName`** covering include/exclude
  semantics, case-insensitivity, path matching, and input immutability.

### Fixed

- **Top Sessions panel truncating the calls column.** Row width filled the
  full panel width without leaving room for the border and padding, so Ink
  truncated the last 4 characters -- landing exactly on the calls column and
  producing rows like `$182.58 ...` with no value.
- **SwiftBar custom plugin directory** now honoured when installing the
  menubar widget. Reads the configured path from SwiftBar's defaults before
  falling back to the standard location. Contributed by @Galeas.
- **`status --format menubar` per-provider today totals** now respect
  `--project`/`--exclude`. The main period blocks already did, the provider
  breakdown loop was the one spot that bypassed the filter.

## 0.6.0 - 2026-04-16

### Added

- **GitHub Copilot provider.** Parses `~/.copilot/session-state/*/events.jsonl`
  and tracks model changes via `session.model_change` events. Picks up six new
  model prices (`gpt-4.1`, `gpt-4.1-mini`, `gpt-4.1-nano`, `gpt-5-mini`, `o3`,
  `o4-mini`). Contributed by @theodorosD. Note: Copilot logs only output
  tokens, so cost rows will sit below actual API cost.
- **All Time period (key `5`).** Shows every recorded session since TokenTracker
  started tracking. Daily Activity expands to every available day instead of
  the fixed 14- or 31-day window. `tokentracker report -p all` also works from
  the CLI. Contributed by @lfl1337.
- **avg/s column in By Project.** Average cost per session next to the
  existing total cost and session count. Surfaces projects where individual
  sessions are expensive even if the total is modest. Contributed by @lfl1337.
- **Top Sessions panel.** Highlights the five most expensive sessions across
  all projects with date, project, cost, and API call count. Helps spot
  outliers that drag weekly or monthly totals. Contributed by @lfl1337.

### Fixed

- `modelDisplayName` now matches longest key first so `gpt-4.1-mini` resolves
  to `GPT-4.1 Mini` instead of `GPT-4.1`.
- `TopSessions` handles missing `firstTimestamp` gracefully with a
  `----------` placeholder instead of rendering a stray whitespace row.

## 0.5.0 - 2026-04-15

### Added

- **Cursor IDE support.** Reads token usage from Cursor's local SQLite
  database. Shows activity classification, model breakdown, and a Languages
  panel extracted from code blocks. Costs estimated using Sonnet pricing for
  Auto mode (labeled clearly). Supports macOS, Linux, and Windows paths.
- SQLite adapter with lazy-loaded `better-sqlite3` (optional dependency).
  Claude Code and Codex users are completely unaffected if it is not installed.
- File-based result cache for Cursor. First run parses the database (can take
  up to a minute on very large databases); subsequent runs load from cache
  in under 250ms. Cache auto-invalidates when Cursor modifies the database.
- Provider-specific dashboard layout. Cursor shows a Languages panel instead
  of Core Tools, Shell Commands, and MCP Servers (Cursor does not log these).
- Provider color coding in the dashboard tab bar (Claude: orange, Codex: green,
  Cursor: cyan).
- Broader activity classification patterns: file extensions, script references,
  URLs, and HTTP status codes now trigger more accurate categories.
- Debounced period switching. Arrow keys wait 600ms before loading data so
  quickly scrolling through periods skips intermediate loads. Number keys
  still load immediately.
- Dynamic version reading from package.json (no more hardcoded version string).

### Fixed

- CLI `--version` reported stale 0.4.1 since v0.4.2. Closes #38.

## 0.4.4 - 2026-04-15

### Added

- Auto-refresh flag. `tokentracker report --refresh 60` reloads data at a set
  interval. Works on `report`, `today`, and `month` commands. Default off.
- Readable project names. Strips home directory prefix from encoded paths,
  shows 3 path segments for more context. Home dir sessions display as "home".
- Responsive dashboard reflows on terminal resize via Ink's useWindowSize
  hook. Width cap raised from 104 to 160 columns. Contributed by @AleBles.
- Total downloads and install size badges in README.

### Fixed

- Agent/subagent session files were excluded, dropping ~46% of API calls.
  Subagent sessions live in separate subagents/ directories with unique
  message IDs and are now included. Closes #17.
- Codex cache hit always showed 100%. OpenAI includes cached tokens inside
  input_tokens (unlike Anthropic). Normalized to prevent double-counting
  in cost calculation and cache hit display. Closes #21.
- CSV formula injection. Cells starting with =, +, -, @ are prefixed with
  an apostrophe before CSV escaping. Contributed by @serabi.
- Menubar "Open Full Report" and "Export CSV" actions broken for npm-installed
  users. Invokes resolved binary directly instead of assuming ~/tokentracker
  checkout. Currency picker used nonexistent `config currency` subcommand.
  Contributed by @MukundaKatta. Closes #32, #27.
- Activity panel moved from full-width to half-width row for better space
  usage on wide terminals.

## 0.4.1 - 2026-04-14

### Added

- Multi-currency support. `tokentracker currency GBP` sets display currency (162 ISO
  4217 codes). Exchange rates from Frankfurter API (ECB data, 24h cache). Applies
  to dashboard, status, menubar, and exports. Contributed by @BlairWelsh.
- 30-day rolling window period (`tokentracker report -p 30days`, key `3` in TUI).
  Distinct from calendar month. Contributed by @oysteinkrog.
- Menubar currency picker with 17 common currencies.

### Fixed

- Export "30 Days" period now uses actual 30-day range instead of calendar month.

## 0.4.0 - 2026-04-14

### Added

- Codex (OpenAI) support. Parses sessions from ~/.codex/sessions/ with full
  token tracking, cost calculation, task classification, and tool breakdown.
- Provider plugin system. Adding a new provider (Pi, OpenCode, Amp) is a
  single file in src/providers/.
- TUI provider toggle. Press p to cycle All / Claude / Codex. Auto-detects
  which providers have session data on disk. Hidden when only one is present.
- --provider flag on all CLI commands: report, today, month, status, export.
  Values: all (default), claude, codex.
- Codex tool normalization: exec_command -> Bash, read_file -> Read,
  write_file/apply_diff/apply_patch -> Edit, spawn_agent -> Agent.
- Codex model pricing: gpt-5, gpt-5.3-codex, gpt-5.4, gpt-5.4-mini with
  hardcoded fallbacks to prevent LiteLLM fuzzy matching mispricing.
- CODEX_HOME environment variable support for custom Codex data directories.
- Menubar per-provider cost breakdown when multiple providers have data.
- 1-minute in-memory cache with LRU eviction for instant provider switching.
- 10 new tests (Codex parser, provider registry, tool/model mapping).

### Fixed

- Model name fuzzy matching: gpt-5.4-mini no longer mispriced as gpt-5
  (more specific prefixes checked first).

## 0.3.1 - 2026-04-14

### Added

- Shell Commands breakdown panel showing which CLI binaries are used most
  (git, npm, docker, etc.). Parses compound commands (&&, ;, |) and handles
  quoted strings. Contributed by @rafaelcalleja.

### Changed

- Activity panel is now full-width so the 1-shot column renders cleanly
  on all terminal sizes.

### Fixed

- Crash on unreadable session files (ENOENT). Skips gracefully instead.

## 0.3.0 - 2026-04-14

### Added

- One-shot success rate per activity category. Detects edit/test/fix retry
  cycles (Edit -> Bash -> Edit) within each turn. Shows 1-shot percentage
  in the By Activity panel for categories that involve code edits.

### Fixed

- Turn grouping: tool-result entries (type "user" with no text) no longer
  split turns. Previously inflated Conversation category by 3-5x at the
  expense of Coding, Debugging, and other edit-heavy categories.

## 0.2.0 - 2026-04-14

### Added

- Claude Desktop (code tab) session support. Scans local-agent-mode-sessions
  in addition to ~/.claude/projects/. Same JSONL format, deduplication across
  both sources. macOS, Windows, and Linux paths.
- CLAUDE_CONFIG_DIR environment variable support. Falls back to ~/.claude if
  not set.

### Fixed

- npm package trimmed from 1.1MB to 41KB by adding files field (ships dist/
  only).
- Image URLs switched to jsDelivr CDN for npm readme rendering.

## 0.1.1 - 2026-04-13

### Fixed

- Readme image URLs for npm rendering.

## 0.1.0 - 2026-04-13

### Added

- Interactive TUI dashboard built with Ink (React for terminals).
- 13-category task classifier (coding, debugging, exploration, brainstorming,
  etc.) using tool usage patterns and keyword matching. No LLM calls.
- Breakdowns by daily activity, project, model, task type, core tools, and
  MCP servers.
- Gradient bar charts (blue to amber to orange) inspired by btop.
- Responsive layout: side-by-side panels at 90+ cols, stacked below.
- Keyboard navigation: arrow keys switch Today/7 Days/Month, q to quit.
- Column headers on all panels.
- Bottom status bar with key hints (interactive mode only).
- Per-panel accent border colors with rounded corners.
- SwiftBar/xbar menu bar widget with flame icon, activity breakdown, model
  costs, and token stats. Refreshes every 5 minutes.
- CSV and JSON export with Today, 7 Days, and 30 Days periods.
- LiteLLM pricing integration with 24h cache and hardcoded fallback.
  Supports input, output, cache write, cache read, web search, and fast
  mode multiplier.
- Message deduplication by API message ID across all session files.
- Date-range filtering per entry (not per session) to prevent session bleed.
- Compact status command with terminal, menubar, and JSON output formats.
