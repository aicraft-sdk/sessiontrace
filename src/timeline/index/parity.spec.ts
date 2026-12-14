import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { appendEvent } from '../store.js'
import type { TimelineEvent } from '../types.js'
import { listen } from '../server.js'

// FIX-1: Golden-parity test for /api/timeline.json.
//
// Scenario: a fresh install ships JSONL events from `tokentracker hook-handler`
// (live captures) AND has historical sessions in `~/.claude/projects/<projectId>/*.jsonl`
// that the synthesizer can derive timeline events from.
//
// Before Phase 01 cutover, /api/timeline.json returned the JSONL+synth merge.
// After Phase 01 cutover, it ONLY returned indexed (= JSONL-only, after
// best-effort ingestEvent). Synth events were silently dropped until the user
// ran `tokentracker reindex --full`. This is a golden-parity violation.
//
// This test asserts /api/timeline.json contains both live + synth events
// without any reindex step. It uses the actual HTTP server (server.ts) so we
// catch the cutover bug in the very wiring it broke.

let root: string
let timelineDir: string
let claudeConfigDir: string
let dbPath: string

const ORIG_CLAUDE_CONFIG_DIR = process.env['CLAUDE_CONFIG_DIR']
const ORIG_TIMELINE_DIR = process.env['TOKENTRACKER_TIMELINE_DIR']
const ORIG_INDEX_DB = process.env['TOKENTRACKER_INDEX_DB']

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'parity-test-'))
  timelineDir = join(root, 'events')
  claudeConfigDir = join(root, 'claude')
  dbPath = join(root, 'index.sqlite')
  process.env['TOKENTRACKER_TIMELINE_DIR'] = timelineDir
  process.env['CLAUDE_CONFIG_DIR'] = claudeConfigDir
  process.env['TOKENTRACKER_INDEX_DB'] = dbPath
})

afterEach(() => {
  if (ORIG_CLAUDE_CONFIG_DIR === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = ORIG_CLAUDE_CONFIG_DIR
  if (ORIG_TIMELINE_DIR === undefined) delete process.env['TOKENTRACKER_TIMELINE_DIR']
  else process.env['TOKENTRACKER_TIMELINE_DIR'] = ORIG_TIMELINE_DIR
  if (ORIG_INDEX_DB === undefined) delete process.env['TOKENTRACKER_INDEX_DB']
  else process.env['TOKENTRACKER_INDEX_DB'] = ORIG_INDEX_DB
  rmSync(root, { recursive: true, force: true })
})

function writeSynthSession(projectDir: string, sessionId: string, lines: object[]): void {
  const dir = join(claudeConfigDir, 'projects', projectDir)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId}.jsonl`)
  writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
}

async function fetchJson(port: number, path: string): Promise<unknown> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`)
  return r.json()
}

describe('FIX-1: /api/timeline.json parity (JSONL + synth on fresh install)', () => {
  it('returns both live JSONL events AND synth events without a reindex step', async () => {
    // 1) live event via the JSONL store (simulates a hook-handler write).
    const liveEvent: TimelineEvent = {
      ts: '2026-04-27T10:00:00.000Z',
      sessionId: 'live-sess-1',
      projectId: '-Users-foo-bar',
      cwd: '/Users/foo/bar',
      hookType: 'PreToolUse',
      toolName: 'Bash',
      toolUseId: 'live-tu-1',
    }
    await appendEvent(liveEvent, timelineDir)

    // 2) synth source: a Claude session transcript with one tool_use.
    writeSynthSession('-Users-foo-bar', 'synth-sess-1', [
      {
        type: 'assistant',
        timestamp: '2026-04-27T11:00:00Z',
        sessionId: 'synth-sess-1',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'tool_use', id: 'synth-tu-1', name: 'Read', input: { file_path: '/etc/hosts' } },
          ],
        },
      },
    ])

    // 3) start server (no reindex run beforehand!) and hit /api/timeline.json
    const { server, port } = await listen(0)
    try {
      // Fixture timestamps are fixed dates, so ask for all history: the default 24 h window is not what this parity contract is about.
      const data = await fetchJson(port, '/api/timeline.json?all=1') as TimelineEvent[]
      expect(Array.isArray(data)).toBe(true)
      // Live event must be present.
      const live = data.find(e => e.toolUseId === 'live-tu-1')
      expect(live, 'live JSONL event missing from /api/timeline.json').toBeDefined()
      // Synth event must ALSO be present — this is the parity contract.
      const synth = data.find(e => e.toolUseId === 'synth-tu-1')
      expect(synth, 'synth event missing — fresh install loses historical visibility').toBeDefined()
      expect(synth!.toolName).toBe('Read')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 15000)

  it('/api/sessions.json includes synth-only sessions on fresh install', async () => {
    // Synth-only fixture (no live JSONL at all) — this is the most common
    // fresh-install case for users who just adopted tokentracker.
    writeSynthSession('-Users-foo-bar', 'synth-sess-2', [
      {
        type: 'assistant',
        timestamp: '2026-04-27T11:00:00Z',
        sessionId: 'synth-sess-2',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'tool_use', id: 'synth-tu-2', name: 'Grep', input: { pattern: 'foo' } },
          ],
        },
      },
    ])

    const { server, port } = await listen(0)
    try {
      const data = await fetchJson(port, '/api/sessions.json') as Array<{ sessionId: string }>
      expect(Array.isArray(data)).toBe(true)
      const found = data.find(s => s.sessionId === 'synth-sess-2')
      expect(found, 'synth-only session missing from /api/sessions.json').toBeDefined()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 15000)
})
