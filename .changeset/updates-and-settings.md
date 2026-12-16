---
"sessiontrace": minor
---

Updates and a Settings page, with no paid signing.

- `serve` dashboard: your version under the logo with a badge when a newer one is out, and a new **Settings** tab with the update check toggle, **Check Now** and **Update** (runs `npm install -g sessiontrace@<version>` for global npm installs you can write to, otherwise shows the command to run). The update routes that change something accept only same-machine JSON requests from the dashboard itself.
- `sessiontrace update` installs the newest version, or prints the command to run; `--check` only reports.
- The update check asks the npm registry for the latest version at most once a day, only from `serve` (while the dashboard is open) and `update`, never from hooks. Off with the toggle (`updates.check: false`) or `SESSIONTRACE_NO_UPDATE_CHECK=1`.
- Mac app: the version in the menu bar menu, **Update to x.y.z…** there once an update is found, and **Update and Restart** in Settings. The update check is a ticked box on the Welcome window and nothing is checked before it is done; then it runs at launch and daily. Updates install in place with no second Open Anyway. The dashboard window's Settings tab opens the app's Settings.
- Release builds of the Mac app fail without the update signing key, so no release ships an app that cannot update; test builds can point at a test update feed.
