---
"sessiontrace": minor
---

Estimated costs are marked as estimates. Cursor calls in Auto mode (priced as Sonnet), Cursor replies without exact token counts, and cursor-agent sessions now carry an estimate flag from the parser to every place a cost appears: a ≈ before the amount, with how much of it is estimated, in the `serve` Token Tracker, the terminal dashboard, `status`, the Mac app's menu bar and the MCP tools (`estimatedUSD`). JSON reports gain `estimatedCost` next to each `cost`, `/api/app/summary.json` gains `today.estimatedCost` and `live.sessions[].estimatedCostUsd`, and CSV exports gain an `Estimated` column. The daily cache is rebuilt once (version 6) so past days carry the split too.
