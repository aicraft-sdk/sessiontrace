---
"sessiontrace": minor
---

New `sessiontrace branches`: spend per git branch, with the PRs the agent opened (`gh pr create`) or worked on (`gh pr view|checkout|merge|...`). A session that switches branches is split turn by turn, so the rows add up. Claude Code records the branch; sessions from other providers are reported as "no branch recorded" instead of being guessed. `--format json` carries the same rows.
