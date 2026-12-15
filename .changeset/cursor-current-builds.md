---
"sessiontrace": minor
---

Cursor usage on current Cursor builds. They write zero token counts per message and leave `conversationId` empty, so Cursor showed almost no usage. Now (ported from upstream codeburn's approach, inside sessiontrace's worker and cache):

- Input comes from Cursor's context meter (`composerData` `promptTokenBreakdown.totalUsedTokens`, else `contextTokensUsed`), once per conversation at its start; without a meter, from the prompt text. Reply output is estimated from the reply text (4 characters per token). Real counts, when a conversation has them, are used as before and nothing is estimated. Estimated calls carry `costIsEstimated`.
- Each conversation is attributed to its workspace folder as a project (named like Claude Code's project directories), and a subagent conversation counts in the one that spawned it.
- A call is keyed by its database row, so counts Cursor rewrites after streaming are not counted twice.
- Cursor's model names (`claude-4.5-sonnet`, `claude-4.5-sonnet-thinking`) are priced as the matching Claude model.
- The Cursor results cache (v5) and the daily cache (v4) are rebuilt once, so past days pick up these and the Claude cost fixes.
