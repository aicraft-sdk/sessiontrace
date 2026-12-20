# Updating and migrating

_Part of the [sessiontrace docs](../README.md#documentation)._

## Updating

```bash
sessiontrace update          # installs the newest version (global npm installs), or prints the command to run
sessiontrace update --check  # only reports your version and the latest one
```

The `serve` dashboard shows your version under the logo, with a badge when a newer one is out, and has a **Settings** tab with **Check Now** and **Update**. Update runs `npm install -g sessiontrace@<version>` when sessiontrace was installed with global npm into a folder you can write to; for pnpm, npx, `sudo` installs or anything else it shows the command to run instead. Restart `serve` afterwards.

The update check asks the npm registry for the latest version number, at most once a day and only while the dashboard is open (and when you run `sessiontrace update`). It never runs from hooks or any other command, and sends nothing about you or your sessions. Turn it off in the Settings tab (`updates.check: false` in `~/.config/sessiontrace/config.json`) or with `SESSIONTRACE_NO_UPDATE_CHECK=1`. The Mac app updates itself, engine included, from its menu bar menu.

## Coming from TokenTracker

sessiontrace is the new name of `@ai-craft/tokentracker`. The `tokentracker` command still works (it is an alias), and hooks installed by `tokentracker init-hooks` keep working.

From 0.5, the data folders carry the new name too. The first sessiontrace command you run (or the Mac app's first start) moves `~/.config/tokentracker/` to `~/.config/sessiontrace/` and `~/.cache/tokentracker/` to `~/.cache/sessiontrace/`, and leaves a link at each old path, so an older copy still finds them. If the move cannot happen, the old folder stays in use, and `sessiontrace doctor` says so. Environment variables are now `SESSIONTRACE_*`. The old `TOKENTRACKER_*` names still work, and when both are set, the `SESSIONTRACE_` one wins.

## Requirements

- Node.js 22+
- Claude Code (`~/.claude/projects/`), Codex (`~/.codex/sessions/`), Cursor, OpenCode, Pi (`~/.pi/agent/sessions/`), OMP (`~/.omp/agent/sessions/`), and/or GitHub Copilot (`~/.copilot/session-state/`)
- For Cursor/OpenCode support: Node 22+ with the built-in `node:sqlite` module (nothing to install)
