---
"sessiontrace": minor
---

sessiontrace for macOS: a menu bar app (desktop/) that bundles the engine and Node.js, so no install or terminal is needed. The CLI, `serve` in the browser and the Cursor cloud setup are unchanged. Engine additions the app uses, also available from the CLI:

- `serve --strict-host` answers only requests whose Host is a loopback name (127.0.0.1, localhost, [::1]), so a web page cannot read the local server through DNS rebinding. Opt-in, because a port forward may present another Host.
- `serve --exit-with-stdin` shuts the server down the normal way when its stdin closes, so it never outlives the program that started it.
- `GET /api/app/summary.json`: today's cost, calls and sessions, and the sessions that are live now (the menu bar's numbers).
