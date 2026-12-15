import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const CLI = join(process.cwd(), 'dist', 'cli.js')

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hook-handler-test-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

// Isolate everything the hook writes: the events dir, the SQLite index (default ~/.claude/state/context-timeline)
// and HOME itself, so the spawned CLI never touches the developer's real (or the suite's decoy) home.
const env = (extra: Record<string, string> = {}) => ({
  ...process.env,
  HOME: root,
  TOKENTRACKER_TIMELINE_DIR: root,
  TOKENTRACKER_INDEX_DB: join(root, 'index.sqlite'),
  ...extra,
})

describe('hook-handler subcommand (CLI smoke)', () => {
  it.skipIf(!existsSync(CLI))('appends one JSONL line for a PreToolUse payload', () => {
    const payload = JSON.stringify({
      session_id: 'sess-cli-1',
      cwd: '/Users/test/project',
      tool_name: 'Read',
      tool_input: { file_path: '/etc/hosts' },
    })
    execFileSync('node', [CLI, 'hook-handler', '--event', 'PreToolUse'], {
      input: payload,
      env: env(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const expected = join(root, '-Users-test-project__sess-cli-1.jsonl')
    expect(existsSync(expected)).toBe(true)
    const lines = readFileSync(expected, 'utf8').split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    const event = JSON.parse(lines[0]!)
    expect(event.hookType).toBe('PreToolUse')
    expect(event.sessionId).toBe('sess-cli-1')
    expect(event.toolName).toBe('Read')
  })

  it.skipIf(!existsSync(CLI))('exits 1 on an unknown --event value', () => {
    expect(() => {
      execFileSync('node', [CLI, 'hook-handler', '--event', 'Bogus'], {
        env: env(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }).toThrow()
  })

  it.skipIf(!existsSync(CLI))('handles empty stdin without crashing', () => {
    execFileSync('node', [CLI, 'hook-handler', '--event', 'Stop'], {
      input: '',
      env: env(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    // Stop event with empty payload writes a degenerate event with
    // empty session/project; we don't strictly assert presence
    // because the CLI handler may decide to skip empties, but the
    // process must exit cleanly.
  })
})
