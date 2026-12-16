---
"sessiontrace": minor
---

Model prices now ship with each release, so costs work offline and nothing is downloaded by default (the old daily LiteLLM download is now opt-in). `sessiontrace pricing` shows which price list is in use. `sessiontrace pricing refresh` downloads the current list once. `sessiontrace pricing auto on`, the new "Model prices" card in Settings, or `SESSIONTRACE_PRICING_REFRESH=1` turn on a daily download. The bundled list includes the Claude 5 models.
