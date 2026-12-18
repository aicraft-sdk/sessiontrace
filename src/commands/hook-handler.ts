import type { Command } from 'commander'
import { warn } from '../fs-utils.js'
import { normalizeClaudeHookPayload } from '../timeline/normalize.js'
import { normalizeCursorHookPayload, isCursorHookEvent, CURSOR_ALL_HOOK_EVENTS } from '../timeline/normalize-cursor.js'
import { appendEvent } from '../timeline/store.js'
import { ingestEvent } from '../timeline/index/ingest.js'
import { evaluateAlerts } from '../alerts/check.js'
import { HomeUnavailableError } from '../paths.js'
import { CLAUDE_HOOK_EVENTS } from './claude-hook-events.js'

const VALID_EVENTS: readonly string[] = CLAUDE_HOOK_EVENTS

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  let data = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) data += chunk
  return data
}

// Cursor path only: a host that never closes stdin must not keep the hook (and Cursor's action) waiting.
const CURSOR_STDIN_TIMEOUT_MS = 2000

async function readStdinBounded(timeoutMs: number): Promise<string> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      warn(`hook-handler: stdin still open after ${timeoutMs} ms; capturing an empty payload`)
      process.stdin.destroy()
      resolve('')
    }, timeoutMs)
  })
  try {
    return await Promise.race([readStdin(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

function parsePayload(raw: string): unknown {
  if (raw.trim().length === 0) return {}
  try {
    return JSON.parse(raw)
  } catch (err) {
    warn(`hook-handler: invalid JSON on stdin (${(err as Error).message}); writing empty event`)
    return {}
  }
}

// Cursor runs this from ~/.cursor/hooks.json. It is strictly fail-open: Cursor's agent must never be blocked or see
// a failed hook because capture broke, so every error is a warning and the exit code is always 0.
async function runCursorHook(eventName: string): Promise<void> {
  if (eventName === 'beforeSubmitPrompt') {
    // Answer first, before reading stdin or touching the store, so nothing below can hold up the user's prompt.
    process.stdout.on('error', () => {/* Cursor closed the pipe: nothing to answer */})
    try { process.stdout.write('{"continue":true}\n') } catch {/* see above */}
  }
  try {
    const event = normalizeCursorHookPayload(eventName, parsePayload(await readStdinBounded(CURSOR_STDIN_TIMEOUT_MS)))
    if (!event) return
    await appendEvent(event)
    try {
      ingestEvent(event)
    } catch (err) {
      warn(`hook-handler: ingestEvent failed (${(err as Error).message}); JSONL still written`)
    }
    evaluateAlerts({ sessionId: event.sessionId }).catch(() => {/* swallow */})
  } catch (err) {
    if (err instanceof HomeUnavailableError) return
    warn(`hook-handler: cursor capture failed (${(err as Error).message})`)
  }
}

export function register(program: Command): void {
  program
    .command('hook-handler')
    .description('Internal: handler for Claude Code hooks (tool calls, prompts, subagents, compaction, notifications, stops and session start/end) and Cursor hooks (--provider cursor). Reads JSON from stdin, appends one TimelineEvent JSONL line. Wired up via `sessiontrace init-hooks`.')
    .requiredOption('--event <name>', `One of: ${VALID_EVENTS.join(', ')} (claude); ${CURSOR_ALL_HOOK_EVENTS.join(', ')} (cursor)`)
    .option('--provider <provider>', '"claude" (default) or "cursor"', 'claude')
    .action(async (opts: { event: string; provider: string }) => {
      if (opts.provider === 'cursor') {
        if (!isCursorHookEvent(opts.event)) {
          process.stderr.write(`hook-handler: --event must be one of ${CURSOR_ALL_HOOK_EVENTS.join(', ')} with --provider cursor; got "${opts.event}"\n`)
          process.exit(1)
        }
        await runCursorHook(opts.event)
        return
      }
      if (opts.provider !== 'claude') {
        process.stderr.write(`hook-handler: --provider must be "claude" or "cursor"; got "${opts.provider}"\n`)
        process.exit(1)
      }
      if (!VALID_EVENTS.includes(opts.event)) {
        process.stderr.write(`hook-handler: --event must be one of ${VALID_EVENTS.join(', ')}; got "${opts.event}"\n`)
        process.exit(1)
      }
      const raw = await readStdin()
      let payload: unknown = {}
      if (raw.trim().length > 0) {
        try {
          payload = JSON.parse(raw)
        } catch (err) {
          warn(`hook-handler: invalid JSON on stdin (${(err as Error).message}); writing empty event`)
          payload = {}
        }
      }
      const event = normalizeClaudeHookPayload(opts.event, payload)
      if (!event) {
        warn(`hook-handler: unrecognized event "${opts.event}"`)
        return
      }
      try {
        await appendEvent(event)
      } catch (err) {
        // No usable HOME and no explicit TOKENTRACKER_TIMELINE_DIR: there is nowhere to capture to. Skip quietly: the
        // hook runs on every tool call and must never fail the host, and nothing may be written relative to the cwd.
        if (err instanceof HomeUnavailableError) return
        throw err
      }
      // Best-effort SQLite index update. Capture must NEVER fail because of
      // index errors — if SQLite write fails for any reason, we warn and
      // continue. The JSONL store is canonical; reindex can rebuild later.
      try {
        ingestEvent(event)
      } catch (err) {
        warn(`hook-handler: ingestEvent failed (${(err as Error).message}); JSONL still written`)
      }
      // fire-and-forget: alert errors must never crash hook-handler
      evaluateAlerts({ sessionId: event.sessionId }).catch(() => {/* swallow */})
    })
}
