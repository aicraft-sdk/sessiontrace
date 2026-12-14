import React from 'react'
import { Box, Text } from 'ink'
import type { TimelineEvent } from '../timeline/types.js'
import { stripAnsi } from '../format.js'

const ORANGE = '#FF8C42'
const DIM = '#555555'

// Color map mirrors davila7/claude-code-templates so users who switch
// between the python implementation and tokentracker recognise the
// timeline at a glance.
const TOOL_COLORS: Record<string, string> = {
  Read: 'green',
  Edit: ORANGE,
  Write: ORANGE,
  Bash: 'red',
  BashOutput: 'red',
  Grep: 'cyan',
  Glob: 'cyan',
  Task: 'magenta',
  WebFetch: 'yellow',
  WebSearch: 'yellow',
  TodoWrite: 'blue',
  NotebookEdit: ORANGE,
}

function colorFor(toolName: string | undefined, hookType: string): string {
  if (toolName && TOOL_COLORS[toolName]) return TOOL_COLORS[toolName]!
  if (toolName && toolName.startsWith('mcp__')) return 'gray'
  if (hookType === 'SessionStart') return 'green'
  if (hookType === 'Stop') return 'red'
  return DIM
}

function formatTime(iso: string): string {
  // Render local-time HH:MM:SS — matches the rest of the TUI's clock
  // displays. The underlying ts is UTC ISO; users compare these rows
  // against their wall clock, not against UTC.
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '--:--:--'
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map(n => String(n).padStart(2, '0'))
    .join(':')
}

function shortSession(sessionId: string): string {
  if (!sessionId) return '------'
  return sessionId.length <= 6 ? sessionId : sessionId.slice(-6)
}

function summarize(event: TimelineEvent): string {
  if (event.hookType === 'SessionStart') {
    return event.sessionSource ? `session start (${event.sessionSource})` : 'session start'
  }
  if (event.hookType === 'Stop') return 'stop'
  if (event.hookType === 'UserPromptSubmit' && event.prompt) return event.prompt
  return event.toolInput ?? ''
}

function fitOneLine(s: string, width: number): string {
  // ANSI was already stripped at write boundary, but defend in depth
  // — also collapse newlines so the row stays single-line.
  const flat = stripAnsi(s).replace(/\s+/g, ' ').trim()
  if (flat.length <= width) return flat
  return flat.slice(0, Math.max(0, width - 1)) + '…'
}

// anomalyCount: optional map from sessionId → anomaly count, passed from parent
// when available (fetched from /api/anomalies.json). Rows with a count > 0 show ⚠ N.
/** The init-hooks hint is only truthful when nothing else (window, loading, error) explains the empty list. */
export function showsInitHint(notice: string | undefined): boolean {
  return !notice
}

export function TimelinePanel({
  events,
  width,
  maxRows = 24,
  anomalyCount,
  notice,
}: {
  events: TimelineEvent[]
  width: number
  maxRows?: number
  anomalyCount?: Map<string, number>
  /** Short message shown under the title (partial or failed load). */
  notice?: string
}) {
  const visible = events.slice(-maxRows).reverse() // newest first
  const summaryWidth = Math.max(20, width - 40)
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={ORANGE} paddingX={1} width={width}>
      <Text bold color={ORANGE}>Context Timeline</Text>
      {notice ? <Text color="yellow" wrap="truncate-end">{notice}</Text> : null}
      {events.length === 0 ? (
        <>
          {showsInitHint(notice) ? (
            <>
              <Text dimColor>No timeline events captured yet.</Text>
              <Text dimColor>Run <Text bold>tokentracker init-hooks</Text> to wire up Claude Code, then start a session.</Text>
            </>
          ) : null}
          <Text dimColor>Press <Text bold color={ORANGE}>esc</Text> to return to the dashboard.</Text>
        </>
      ) : (
        <>
          <Text dimColor wrap="truncate-end">
            {'time'.padEnd(8)} {'session'.padEnd(7)} {'event/tool'.padEnd(18)} summary
          </Text>
          {visible.map((event, i) => {
            const color = colorFor(event.toolName, event.hookType)
            const label = event.toolName ?? event.hookType
            const aC = anomalyCount?.get(event.sessionId) ?? (event.isError ? 1 : 0)
            return (
              <Text key={`${event.ts}-${i}`} wrap="truncate-end">
                <Text dimColor>{formatTime(event.ts).padEnd(8)} </Text>
                <Text dimColor>{shortSession(event.sessionId).padEnd(7)} </Text>
                <Text color={color}>{label.padEnd(18).slice(0, 18)} </Text>
                {aC > 0 ? <Text color="yellow">{'⚠' + aC + ' '}</Text> : null}
                <Text>{fitOneLine(summarize(event), summaryWidth)}</Text>
              </Text>
            )
          })}
          <Text> </Text>
          <Text dimColor>{events.length} event{events.length === 1 ? '' : 's'} captured. Press <Text bold color={ORANGE}>esc</Text> to return.</Text>
        </>
      )}
    </Box>
  )
}
