---
'sessiontrace': patch
---

`sessiontrace log init` now writes the `sessiontrace-worklog` markers into CLAUDE.md and the `sessiontrace-worklog.mdc` Cursor rule. A block or rule installed by an earlier release is still recognised: installing again upgrades it in place (and removes the old rule file), and `--uninstall` removes either.
