# sessiontrace for macOS (desktop/)

A menu bar app around the sessiontrace engine, for people who do not want to run commands.
User guide: [INSTALL.md](INSTALL.md).

## How it fits together

```
sessiontrace.app
├── Contents/MacOS/sessiontrace          the Tauri shell (Rust, src-tauri/src)
├── Contents/MacOS/sessiontrace-node     the official Node.js 22 runtime (desktop/node-version)
└── Contents/Resources/engine/sessiontrace/
    ├── cli.js, cursor-worker.js         the same files npm installs (node build.mjs)
    └── package.json, LICENSE
```

- **Engine.** The app runs `sessiontrace-node cli.js serve --port 7879 --strict-host --exit-with-stdin`
  while it is open (another free port if 7879 is taken). `--exit-with-stdin` makes the engine stop with
  the app even after a crash; `--strict-host` blocks DNS-rebinding pages from reading the local server.
  Nothing about the CLI changes: `npm i -g sessiontrace`, `serve` in a browser and the Cursor cloud setup
  work as before, and both share `~/.cache/sessiontrace`.
- **Dashboard.** A window that loads `http://127.0.0.1:<port>/`, the existing `serve` UI. Links to other
  sites open in the browser. "Open in Browser" opens the same URL.
- **Connect / Disconnect.** Runs `init-hooks --provider claude|cursor --scope user` through the bundled
  engine, with `--command '"<app>/Contents/MacOS/sessiontrace-node" "<app>/…/cli.js"'`, so the hooks
  work without Node on PATH. Status comes from the engine's `GET /api/hooks/status`. If the app moves,
  it re-points the hooks it wrote on the next launch. From a translocated copy (opened from the
  disk image or Downloads) Connect is refused until the app is in Applications.
- **Menu bar.** Polls `GET /api/app/summary.json` every 60 s: today's cost as the menu bar title,
  today's calls, live sessions (up to 5), Open Dashboard, Open in Browser, Settings, Check for Updates (Update to
  x.y.z… once one is found), the version, Quit.
  The app has no Dock icon unless one of its windows is open.
- **Settings.** Connections, Open at login (a LaunchAgent via tauri-plugin-autostart, off by default),
  Updates (the version, Check for Updates, Update and Restart, and the automatic check: on by default, shown
  on the Welcome window too), data and log folders, uninstall steps. Stored in
  `~/Library/Application Support/dev.aicraft.sessiontrace/settings.json`.
- **Security.** Only the bundled `welcome.html` and `settings.html` may call the app's commands
  (`capabilities/default.json` + the app manifest in `build.rs`); the dashboard window is a remote
  origin with no capabilities. A strict CSP applies to the bundled pages. No telemetry.
- **Updates.** tauri-plugin-updater checks
  `https://github.com/aicraft-sdk/sessiontrace/releases/latest/download/latest.json` and asks before
  installing. The automatic check waits until the Welcome window is done, then runs 10 s after launch and
  daily; the menu item and Settings check on demand. Update bundles are signed with the Tauri updater key
  (see below), a free Ed25519 key of our own, not an Apple certificate; builds without the key (local builds)
  have no updater at all. The plugin downloads the bundle itself and swaps it in place, so the new copy has
  no quarantine flag and needs no second Open Anyway. Because the app is ad-hoc signed, macOS sees each
  version as a new identity: the app must not rely on Privacy & Security permissions (TCC), which would be
  asked for again after every update.
- **Dashboard window.** The page has no capabilities, so the app talks to it one way: on page load it sets
  `window.__ST_APP_WINDOW` and sends an `st-app-update` event with a found version (the version badge), and
  the page's Settings tab navigates to `/__app/settings`, which the app turns into opening its Settings window.
- **Signing.** Ad-hoc (`signingIdentity: "-"`), because there is no Apple Developer ID yet, so the
  first launch needs Privacy & Security → Open Anyway (INSTALL.md). With a Developer ID later: set
  `APPLE_SIGNING_IDENTITY`, `APPLE_CERTIFICATE`, notarization credentials in CI, and drop that step.

## Build

Needs Node 22, pnpm, Rust (stable) and, on macOS, Xcode command line tools.

```bash
pnpm install
pnpm desktop:dev        # run the app (builds the engine and fetches Node.js first)
pnpm desktop:build      # .app and .dmg in desktop/src-tauri/target/release/bundle/
```

`tauri build` runs `node desktop/scripts/prepare-engine.mjs`, which builds `dist/`, copies the engine into
`src-tauri/engine/` and downloads Node.js for the target into `src-tauri/binaries/`, checked against
nodejs.org's `SHASUMS256.txt` and cached in `desktop/.cache/`. For an Intel build on Apple Silicon:
`rustup target add x86_64-apple-darwin` and `pnpm exec tauri build --target x86_64-apple-darwin`.

Tests: `cargo test` in `src-tauri/` (needs the prepared engine, or the empty placeholders desktop.yml makes).
The app also builds and runs on Linux for development (`libwebkit2gtk-4.1-dev` and friends).

## CI and releases

- `.github/workflows/desktop.yml` builds both architectures on `macos-latest` for pull requests that touch
  the app or the engine; the `.dmg` files are workflow artifacts.
- `release.yml` calls it for every new `vX.Y.Z` release and attaches
  `sessiontrace_<version>_aarch64.dmg`, `sessiontrace_<version>_x64.dmg`, the signed update bundles and
  `latest.json` to that release. The app's version is `package.json`'s.

### One-time setup for updates

1. Generate the updater key pair (keep the private key secret; losing it means users must download the
   next version by hand): `pnpm exec tauri signer generate -w ~/.tauri/sessiontrace.key`
2. Repository secret `TAURI_SIGNING_PRIVATE_KEY`: the private key file's content
   (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if you set a password).
3. Repository variable `TAURI_UPDATER_PUBKEY`: the public key (`~/.tauri/sessiontrace.key.pub`'s content).

Until both exist, pull request builds have no updater and a release build fails (desktop.yml), so no release
ships an app that cannot update itself. Back the private key up (a password manager): if it is lost, every
user has to download the next version by hand once. Set it up before the first release that ships the app.

### Building releases on your own Mac

GitHub's Apple Silicon runners are sometimes too busy to pick up a job, and GitHub cancels it after a while. A
release can build on a self-hosted macOS runner instead: register it on the repository (Settings → Actions →
Runners; it gets the labels `self-hosted`, `macOS`, `ARM64`), install Xcode's command line tools on it, and set the
repository variable `MAC_RELEASE_RUNNER` to its labels as JSON, e.g. `["self-hosted", "macOS", "ARM64"]`. Only
release runs use it (both architectures; the Intel one is cross-compiled). Pull request builds stay on GitHub's
runners, because the repository is public and a fork's pull request must never run on your machine. Delete the
variable to go back to GitHub's runners.

### Trying an update before a release

Run the `desktop` workflow by hand with `updater_endpoint` set to a `latest.json` URL you control (for example
on a draft or test release), once at the current version and once with a higher version in `package.json`.
Install the first build, upload the second build's `.app.tar.gz` and a `latest.json` for it
(`node desktop/scripts/updater-manifest.mjs`) to that URL, then use Check for Updates. Check that the
app restarts on the new version without Open Anyway, and whether macOS asks about App Management.
