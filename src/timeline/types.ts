// Hook events sessiontrace captures from Claude Code (and, in a later
// phase, Cursor). The Stop / SessionStart / PreToolUse / PostToolUse
// names mirror Claude Code's hook event names verbatim so a single
// store can hold both ecosystems' events without translation.
export type HookType =
  | 'SessionStart'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'UserPromptSubmit'
  // Lifecycle events for debugging (Claude Code names; Cursor's are mapped onto them):
  | 'SubagentStart'
  | 'SubagentStop'
  | 'PreCompact'
  | 'PostCompact'
  | 'SessionEnd'
  // A turn that ended on an API error (rate limit, overload, auth...) instead of a normal Stop.
  | 'StopFailure'
  | 'Notification'
  // Cursor afterAgentResponse: the agent finished an assistant message.
  | 'AgentResponse'

// Events after which the session is no longer working: a normal stop, a turn that died on an API error, or the end
// of the session.
export function isTurnEnd(hookType: string): boolean {
  return hookType === 'Stop' || hookType === 'StopFailure' || hookType === 'SessionEnd'
}

export type TimelineEvent = {
  // UTC ISO timestamp the event was captured at (seconds-precision is fine).
  ts: string
  // Claude Code session UUID. May be empty if the hook fires before a
  // session is established (rare; we still write the event for debug).
  sessionId: string
  // Encoded project key (cwd with '/' replaced by '-'), matches the
  // ~/.claude/projects/<projectId>/ directory layout used elsewhere.
  projectId: string
  // Working directory when the hook fired (raw path, useful for display).
  cwd: string
  hookType: HookType
  // Tool fields are present on Pre/PostToolUse only.
  toolName?: string
  toolInput?: string
  toolOutput?: string
  // Pre→Post elapsed time. Filled in by the timeline reader, not the
  // writer (we write Pre and Post as separate events; the reader can
  // pair them by `tool_use_id` if needed).
  durationMs?: number
  // Token usage delta (when the host shells it through; not always present).
  tokens?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
  // SessionStart "source" passthrough: startup | resume | compact.
  sessionSource?: string
  // For correlating Pre/Post pairs.
  toolUseId?: string
  // PostToolUse: whether the tool call resulted in an error (is_error: true
  // in the Claude Code tool_result block). Used by the error_tool anomaly detector.
  isError?: boolean
  // PostToolUse: raw byte size of tool_output before cleanField() truncation.
  // Populated from `tool_output_bytes` SQLite column (Phase 06 schema migration).
  // Used by the mega_output anomaly detector (threshold: 51200 bytes = 50 KB).
  toolOutputBytes?: number
  // UserPromptSubmit: the prompt text (truncated to MAX_FIELD_BYTES).
  prompt?: string
  // Identity in the underlying Claude Code transcript. Used to build
  // the parent/child graph for the multi-column flow diagram. uuid
  // identifies this event; parentUuid points at the immediate parent
  // event (assistant message that produced this tool_use, or the user
  // turn that produced this assistant). isSidechain is Claude Code's
  // marker that this event belongs to a subagent (Task tool spawn).
  uuid?: string
  parentUuid?: string
  isSidechain?: boolean
  // Sub-agent identifier from Claude Code's transcript. Subagents
  // live in separate <sessionId>/subagents/agent-<id>.jsonl files and
  // every entry carries the same agentId. Used to group events into
  // columns in the flow-diagram view.
  agentId?: string
  // Subagent type (Explore, general-purpose, Cursor's explore/generalPurpose...) on SubagentStart/SubagentStop.
  agentType?: string
  // Why or how a lifecycle event happened, as the host names it: SessionEnd reason, StopFailure error type
  // (rate_limit, server_error...), Cursor stop/subagent status (completed, aborted, error), compaction trigger
  // (manual, auto) or notification type (permission_prompt, idle_prompt...).
  reason?: string
  // Human-readable text that goes with it, truncated like every other field: the notification message, the API error
  // details, the subagent's last message, the compaction summary or the agent's reply.
  detail?: string
  // Context window at the time of the event, when the host reports it (Cursor preCompact).
  context?: {
    tokens?: number
    windowSize?: number
    percent?: number
    messages?: number
  }
}

// Field-size cap to keep the JSONL store bounded. Tool inputs/outputs
// can be MB-scale; we never need that for the timeline view.
export const MAX_FIELD_BYTES = 4096
