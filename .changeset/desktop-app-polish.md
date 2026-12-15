---
"sessiontrace": patch
---

Mac app polish: the welcome screen comes back while no tool is connected, the app menu has Settings (⌘,), Open Dashboard and a Quit (⌘Q) that always quits, also from the Dock. `serve --app` (used by the app) makes the dashboard point to the app's Settings instead of CLI commands; plain `serve` is unchanged.
