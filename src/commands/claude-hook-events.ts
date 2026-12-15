// Every Claude Code event `init-hooks` installs, `hook-handler` accepts and `doctor` expects. UserPromptSubmit records
// the prompts; PostToolUseFailure is the only event Claude Code sends for a tool call that failed. The lifecycle
// events feed the session debugger: subagent lanes, compactions, notifications (permission waits, idle), turns that
// died on an API error (StopFailure: rate limits, overloads) and the end of the session.
export const CLAUDE_HOOK_EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop',
  'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact', 'Notification', 'StopFailure', 'SessionEnd',
] as const

// Events whose hook Claude Code waits for. Capture never decides anything, so every other event runs with
// `async: true` and Claude Code does not wait for it. These three stay synchronous because they come at the end of a
// turn or session: `claude -p` kills async hooks that are still running at teardown, which would lose the event.
const SYNC_HOOK_EVENTS: ReadonlySet<string> = new Set(['Stop', 'StopFailure', 'SessionEnd'])

export function isAsyncClaudeHookEvent(event: string): boolean {
  return !SYNC_HOOK_EVENTS.has(event)
}
