import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Capture must NEVER fail because of index errors. We point the SQLite
// index at an unwritable path and assert the JSONL file still gets the
// event line. This is the contract from the Phase-01 plan: best-effort
// SQLite write, never propagated to the user.

const CLI = join(process.cwd(), 'dist', 'cli.js')

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hook-resilience-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('hook-handler best-effort SQLite ingest', () => {
  it.skipIf(!existsSync(CLI))('JSONL append succeeds even when SQLite path is unwritable', () => {
    const timelineDir = join(root, 'events')
    // Create a directory at the index DB path so DatabaseSync cannot create
    // a file there. This will make ingestEvent throw inside the try/catch.
    const dbPath = join(root, 'index.sqlite')
    mkdirSync(dbPath, { recursive: true })

    const payload = JSON.stringify({
      session_id: 'sess-resil-1',
      cwd: '/Users/test/project',
      tool_name: 'Read',
      tool_input: { file_path: '/etc/hosts' },
    })
    execFileSync('node', [CLI, 'hook-handler', '--event', 'PreToolUse'], {
      input: payload,
      env: {
        ...process.env,
        TOKENTRACKER_TIMELINE_DIR: timelineDir,
        TOKENTRACKER_INDEX_DB: dbPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    // JSONL line was written despite the SQLite path being unusable.
    const expected = join(timelineDir, '-Users-test-project__sess-resil-1.jsonl')
    expect(existsSync(expected)).toBe(true)
    const lines = readFileSync(expected, 'utf8').split('\n').filter(Boolean)
    expect(lines).toHaveLength(1)
    const event = JSON.parse(lines[0]!)
    expect(event.hookType).toBe('PreToolUse')
    expect(event.sessionId).toBe('sess-resil-1')
  })
})

// Sanity: the test fixture above relies on `dist/cli.js` existing. If this
// suite runs without a build, all assertions are skipped (it.skipIf).
// We DO want at least one assertion that always runs to flag misconfig.
describe('test fixture sanity', () => {
  it('has a writable temp root', () => {
    const file = join(root, 'sanity.txt')
    writeFileSync(file, 'ok')
    expect(existsSync(file)).toBe(true)
  })
})
