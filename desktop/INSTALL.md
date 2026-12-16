# Install sessiontrace on your Mac

sessiontrace for Mac is a menu bar app. It needs nothing else installed: no Node.js, no terminal.
It works on macOS 12 (Monterey) or later, on Apple Silicon and Intel Macs.

## 1. Download

Open the [latest release](https://github.com/aicraft-sdk/sessiontrace/releases/latest) and download the `.dmg` for your Mac:

- **Apple Silicon** (M1, M2, M3, M4 and later): `sessiontrace_<version>_aarch64.dmg`
- **Intel**: `sessiontrace_<version>_x64.dmg`

Not sure? Apple menu  → **About This Mac**: "Chip: Apple M…" means Apple Silicon, "Processor: Intel" means Intel.

## 2. Move it to Applications

Open the `.dmg` and drag **sessiontrace** onto the **Applications** folder. Then eject the disk image.

Always open sessiontrace from Applications. If you open it straight from the disk image or the
Downloads folder, macOS runs it from a temporary copy, and sessiontrace asks you to move it first.

## 3. Allow it to open (first launch only)

sessiontrace is open source and is not yet signed with an Apple Developer ID, so macOS blocks the
first launch with a message like *"sessiontrace" Not Opened* or *Apple could not verify "sessiontrace"
is free of malware*. This is expected. To allow it, once:

1. Double-click **sessiontrace** in Applications. When the warning appears, click **Done** (or **OK**).
   Do not click **Move to Trash**.
2. Open  → **System Settings** → **Privacy & Security**.
3. Scroll down to the **Security** section. You will see *"sessiontrace" was blocked to protect your Mac.*
4. Click **Open Anyway**, and confirm with your password or Touch ID.
5. In the dialog that follows, click **Open Anyway** again.

From then on sessiontrace opens normally, including after updates: an update installs in place and does not
need **Open Anyway** again.

On macOS 14 (Sonoma) and earlier you can also Control-click (or right-click) the app in Applications,
choose **Open**, and then **Open** again in the dialog.

## 4. Connect Claude Code and Cursor

The first time it opens, sessiontrace shows a **Welcome** window that looks for Claude Code and Cursor.
Click **Connect** next to each tool you use.

- **What Connect does:** it adds sessiontrace's hooks to the tool's own settings file on your Mac
  (`~/.claude/settings.json` for Claude Code, `~/.cursor/hooks.json` for Cursor), so each session is
  recorded as it happens. It is the same as running `sessiontrace init-hooks` in a terminal.
- **Nothing signs in anywhere,** and no account is needed.
- **Cursor:** restart Cursor after connecting so it loads the hooks.
- **Disconnect** (in Settings) removes the hooks again and leaves your other settings alone.

Sessions you already had are read from the tools' own files, so your history shows up even before you
connect.

## 5. Use it

sessiontrace lives in the menu bar, next to the clock, showing today's cost. Click it for:

- **Today** and the **live sessions** running now
- **Open Dashboard**: the full sessiontrace dashboard (Token Tracker, Context Timeline, Work Log) in a window
- **Open in Browser**: the same dashboard in your browser
- **Settings…**: connections, open at login, updates, data and logs folders
- **Update to x.y.z…** when a new version is out (otherwise **Check for Updates…**)
- the version you have, just above **Quit**

Closing the dashboard window keeps sessiontrace in the menu bar. **Quit sessiontrace** from its menu stops it.

### Settings

- **Open at login** is off by default. Turn it on to have sessiontrace start in the menu bar when you log in.
- **Check for updates** is on the Welcome window and in Settings, ticked by default. Once you have clicked
  **Open the Dashboard**, the app looks for a new version on GitHub shortly after it starts and then once a day,
  and asks before installing it. Nothing is checked before that. It is the only thing the app sends over the
  network. Untick it to stay fully offline; **Check for Updates** in Settings or the menu still works.

### Updating

Click **Update to x.y.z…** in the menu bar menu, or **Update and Restart** in Settings. sessiontrace downloads the
new version, checks its signature, replaces itself in Applications and restarts. No uninstall, no new download,
no second **Open Anyway**; your settings, connections and history stay.

The version you have is shown in the menu bar menu, in Settings, and under the logo in the dashboard (with a
badge when an update is out).

Copies from before the first release with updates (built from a pull request) cannot update themselves:
download the new `.dmg`, drag sessiontrace into Applications, choose **Replace**, and approve it once more with
**Open Anyway**.

## Privacy

Everything stays on your Mac: session data is read from Claude Code's and Cursor's local files and kept in
`~/.cache/sessiontrace` (`~/.cache/tokentracker` before version 0.5, moved once on first start). The dashboard runs on `127.0.0.1` and only answers your own machine. There is no
account and no telemetry. The app itself only makes the optional update check (GitHub). The engine, same as
the command-line version, downloads public data and never uploads your sessions: the model price list
(LiteLLM's pricing file on GitHub) and, only if you pick a currency other than USD, exchange rates
(frankfurter.app).

## Uninstall

1. **Settings… → Connections**: click **Disconnect** for Claude Code and Cursor.
2. Quit sessiontrace from its menu.
3. Drag **sessiontrace** from Applications to the Trash.
4. Optional: delete `~/.cache/sessiontrace` and `~/.config/sessiontrace` (and the `~/.cache/tokentracker` and
   `~/.config/tokentracker` links, if you used an older version) to remove your session history and settings.

If you turned on **Open at login**, turn it off first (or remove sessiontrace under System Settings →
General → Login Items).

## Troubleshooting

- **No "Open Anyway" button:** it appears for about an hour after the blocked launch. Double-click the
  app again, then go back to Privacy & Security.
- **"sessiontrace is damaged and can't be opened":** this should not happen with release builds. If it does,
  please [open an issue](https://github.com/aicraft-sdk/sessiontrace/issues). As a workaround, in Terminal:
  `xattr -dr com.apple.quarantine /Applications/sessiontrace.app`, then open it again.
- **macOS asks whether sessiontrace may "manage apps" or "modify apps" during an update:** allow it; the app
  is replacing itself in Applications. If you said no, turn sessiontrace on under System Settings → Privacy &
  Security → App Management, or download the new `.dmg` and replace the app by hand.
- **An update failed:** sessiontrace keeps the version you had. Use **Check for Updates** again later, or download
  the new `.dmg` and replace the app in Applications.
- **Claude Code reports a hook error after moving the app:** open sessiontrace once from its new place; it
  points the hooks at the new location by itself. Or click Disconnect, then Connect.
- **Logs:** Settings… → Data → **Show in Finder** next to *App and engine logs*.

## Already use the command line?

The app and the CLI share the same data, so you can use both. If you connected hooks with
`sessiontrace init-hooks` before, clicking **Connect** in the app points them at the app's engine instead
(nothing is duplicated). The app's dashboard runs on port 7879, so `sessiontrace serve` (port 7878) can run
alongside it.
