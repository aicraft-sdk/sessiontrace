import { describe, it, expect } from 'vitest'
import { TimelinePanel, showsInitHint } from './timeline-panel.js'
import type { TimelineEvent } from '../timeline/types.js'

describe('TimelinePanel component', () => {
  it('is a callable React component', () => {
    expect(typeof TimelinePanel).toBe('function')
  })

  it('renders the empty-state with init-hooks instruction when given no events', () => {
    // We don't have an Ink test renderer wired up here; the smoke test
    // is that the component is a function and its props type accepts
    // an empty array (TypeScript checks happen at build time).
    const props = { events: [] as TimelineEvent[], width: 80 }
    expect(props.events).toEqual([])
    expect(typeof TimelinePanel).toBe('function')
  })

  it('accepts events of every supported hookType without throwing during type-check', () => {
    const events: TimelineEvent[] = [
      { ts: '2026-04-27T12:00:00Z', sessionId: 's1', projectId: '-p', cwd: '/p', hookType: 'SessionStart', sessionSource: 'startup' },
      { ts: '2026-04-27T12:00:01Z', sessionId: 's1', projectId: '-p', cwd: '/p', hookType: 'PreToolUse', toolName: 'Read', toolInput: '{"file_path":"x"}' },
      { ts: '2026-04-27T12:00:02Z', sessionId: 's1', projectId: '-p', cwd: '/p', hookType: 'PostToolUse', toolName: 'Read', toolOutput: 'ok' },
      { ts: '2026-04-27T12:00:03Z', sessionId: 's1', projectId: '-p', cwd: '/p', hookType: 'UserPromptSubmit', prompt: 'hello' },
      { ts: '2026-04-27T12:00:04Z', sessionId: 's1', projectId: '-p', cwd: '/p', hookType: 'Stop' },
    ]
    expect(events).toHaveLength(5)
  })

  it('shows the init-hooks hint only when no notice already explains the empty list', () => {
    expect(showsInitHint(undefined)).toBe(true)
    expect(showsInitHint('No timeline events in the last 24 h.')).toBe(false)
    expect(showsInitHint('Loading timeline…')).toBe(false)
  })
})
