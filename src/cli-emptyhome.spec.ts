import { describe, it, expect, afterAll } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Integration test: runs the BUILT CLI (`nx build sessiontrace` first), like cli-plan.spec.ts. The environment is
// exactly {PATH, HOME: ''} and the working directory is a fresh temp dir, so anything created relative to the cwd
// (./.cache, ./.config, ./.claude) shows up in it. No real HOME and no real cache dir is involved.
const CLI_PATH = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const made: string[] = []

function emptyCwd(): string {
  const d = mkdtempSync(join(tmpdir(), 'tt-cli-eh-'))
  made.push(d)
  return d
}

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: { PATH: process.env['PATH'] ?? '', HOME: '' },
    encoding: 'utf-8',
    timeout: 60_000,
  })
}

afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('built CLI with an empty HOME', () => {
  it('the CLI is built', () => {
    expect(existsSync(CLI_PATH)).toBe(true)
  })

  it('report exits 1, prints the HOME message, creates nothing in the cwd', () => {
    const cwd = emptyCwd()
    const r = runCli(['report', '--period', 'today'], cwd)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('sessiontrace: the home directory is empty or not an absolute path, so sessiontrace data cannot be located (set HOME)')
    expect(readdirSync(cwd)).toEqual([])
  })

  it('log start --store <abs> still exits 0 and appends one event', () => {
    const cwd = emptyCwd()
    const store = join(emptyCwd(), 'e.jsonl')
    const r = runCli(['log', 'start', '--title', 'eh-spec', '--project-path', cwd, '--store', store], cwd)
    expect(r.status).toBe(0)
    expect(readFileSync(store, 'utf8').trim().split('\n')).toHaveLength(1)
    expect(readdirSync(cwd)).toEqual([])
  })
})

// The Claude Code hook runs on every tool call and must never fail the host: it needs HOME (or an explicit timeline
// dir and index db) and nothing else, so a bad cache or config override must not stop capture.
describe('built CLI hook-handler never fails the host over paths it does not read', () => {
  const payload = JSON.stringify({ session_id: 's-hook', cwd: '/proj/x', tool_name: 'Read', tool_input: { file_path: '/proj/x/a.ts' } })

  function runHook(cwd: string, env: Record<string, string>) {
    return spawnSync(process.execPath, [CLI_PATH, 'hook-handler', '--event', 'PreToolUse'], {
      cwd,
      env: { PATH: process.env['PATH'] ?? '', ...env },
      input: payload,
      encoding: 'utf-8',
      timeout: 60_000,
    })
  }

  it('relative TOKENTRACKER_CACHE_DIR and an empty HOME: exit 0, nothing created in the cwd (capture is skipped)', () => {
    const cwd = emptyCwd()
    const r = runHook(cwd, { HOME: '', TOKENTRACKER_CACHE_DIR: 'relative/cache', TOKENTRACKER_CONFIG_DIR: 'relative/config' })
    expect(r.status).toBe(0)
    expect(r.stderr).toBe('')
    expect(readdirSync(cwd)).toEqual([])
  })

  it('relative TOKENTRACKER_CACHE_DIR with a valid HOME: the event IS captured', () => {
    const cwd = emptyCwd()
    const home = emptyCwd()
    const timeline = emptyCwd()
    const r = runHook(cwd, {
      HOME: home,
      TOKENTRACKER_CACHE_DIR: 'relative/cache',
      TOKENTRACKER_CONFIG_DIR: 'relative/config',
      TOKENTRACKER_TIMELINE_DIR: timeline,
      TOKENTRACKER_INDEX_DB: join(timeline, 'index.sqlite'),
    })
    expect(r.status).toBe(0)
    const files = readdirSync(timeline).filter((f) => f.endsWith('.jsonl'))
    expect(files).toHaveLength(1)
    expect(readFileSync(join(timeline, files[0] as string), 'utf8')).toContain('s-hook')
    expect(readdirSync(cwd)).toEqual([])
  })

  it('an empty HOME with an explicit timeline dir still captures', () => {
    const cwd = emptyCwd()
    const timeline = emptyCwd()
    const r = runHook(cwd, { HOME: '', TOKENTRACKER_TIMELINE_DIR: timeline, TOKENTRACKER_INDEX_DB: join(timeline, 'index.sqlite') })
    expect(r.status).toBe(0)
    expect(readdirSync(timeline).filter((f) => f.endsWith('.jsonl'))).toHaveLength(1)
    expect(readdirSync(cwd)).toEqual([])
  })
})
