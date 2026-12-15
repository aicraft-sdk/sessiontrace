// Every Claude Code event `init-hooks` installs, `hook-handler` accepts and `doctor` expects. UserPromptSubmit records
// the prompts; PostToolUseFailure is the only event Claude Code sends for a tool call that failed.
export const CLAUDE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop'] as const
