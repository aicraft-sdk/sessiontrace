import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { CURSOR_HOOK_EVENTS } from '../timeline/normalize-cursor.js'
import { CLAUDE_HOOK_EVENTS } from './claude-hook-events.js'

// The real `hook-handler` and `init-hooks` commands in a real child process, exactly as Cursor runs them: payload on
// stdin, JSON answer on stdout, exit code checked. Bundled here so the spec does not depend on a prior `nx build`.
const root = mkdtempSync(join(tmpdir(), 'tt-hook-cursor-'))
const bundle = join(root, 'entry.mjs')

beforeAll(async () => {
  const hookTs = resolve(__dirname, 'hook-handler.ts').replace(/\\/g, '/')
  const initTs = resolve(__dirname, 'init-hooks.ts').replace(/\\/g, '/')
  await build({
    stdin: {
      contents: `import { Command } from 'commander'
import { register as hook } from '${hookTs}'
import { register as init } from '${initTs}'
const program = new Command()
hook(program)
init(program)
await program.parseAsync(process.argv)
`,
      resolveDir: __dirname, sourcefile: 'entry.ts', loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: bundle, logLevel: 'silent',
    external: ['node:*', 'node:sqlite', 'sqlite', 'bufferutil', 'utf-8-validate'],
    banner: { js: "import { createRequire as __cjsCreateRequire } from 'module';\nconst require = __cjsCreateRequire(import.meta.url);" },
    alias: { 'react-devtools-core': resolve(__dirname, '../__stubs__/react-devtools-core.js') },
  })
}, 60_000)

afterAll(() => { rmSync(root, { recursive: true, force: true }) })

type Run = { code: number | null; stdout: string; stderr: string }

let n = 0
function sandbox(): { home: string; events: string; env: Record<string, string> } {
  const home = join(root, `h${n++}`)
  mkdirSync(home, { recursive: true })
  const events = join(home, 'events')
  return {
    home,
    events,
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: home,
      TOKENTRACKER_TIMELINE_DIR: events,
      TOKENTRACKER_INDEX_DB: join(home, 'index.sqlite'),
      TOKENTRACKER_CONFIG_DIR: join(home, 'cfg'),
      TOKENTRACKER_CACHE_DIR: join(home, 'cache'),
    },
  }
}

function run(args: string[], env: Record<string, string>, input = '', cwd = root): Promise<Run> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [bundle, ...args], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('error', rej)
    child.on('close', (code) => res({ code, stdout, stderr }))
    child.stdin.end(input)
  })
}

function storedEvents(dir: string): Array<{ file: string; event: Record<string, unknown> }> {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).flatMap((file) =>
    readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean).map((l) => ({ file, event: JSON.parse(l) as Record<string, unknown> })))
}

const shellPayload = JSON.stringify({
  conversation_id: 'conv-1',
  generation_id: 'gen-1',
  hook_event_name: 'afterShellExecution',
  workspace_roots: ['/Users/dev/proj'],
  user_email: 'someone@example.com',
  command: 'npm test',
  output: 'ok',
  duration: 42,
})

describe('hook-handler --provider cursor', () => {
  it('stores an afterShellExecution payload as a cursor-<conversation> Bash event and exits 0', async () => {
    const s = sandbox()
    const r = await run(['hook-handler', '--provider', 'cursor', '--event', 'afterShellExecution'], s.env, shellPayload)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    const stored = storedEvents(s.events)
    expect(stored).toHaveLength(1)
    expect(stored[0]!.file).toBe('-Users-dev-proj__cursor-conv-1.jsonl')
    expect(stored[0]!.event).toMatchObject({ sessionId: 'cursor-conv-1', hookType: 'PostToolUse', toolName: 'Bash', toolInput: 'npm test', toolOutput: 'ok', durationMs: 42 })
    expect(JSON.stringify(stored[0]!.event)).not.toContain('someone@example.com')
  })

  it('beforeSubmitPrompt answers {"continue":true} and records the prompt', async () => {
    const s = sandbox()
    const r = await run(['hook-handler', '--provider', 'cursor', '--event', 'beforeSubmitPrompt'], s.env,
      JSON.stringify({ conversation_id: 'conv-2', workspace_roots: ['/w'], prompt: 'add a test' }))
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ continue: true })
    expect(storedEvents(s.events).map((e) => e.event)).toMatchObject([{ sessionId: 'cursor-conv-2', hookType: 'UserPromptSubmit', prompt: 'add a test' }])
  })

  it('beforeSubmitPrompt still answers {"continue":true} and exits 0 on invalid JSON stdin', async () => {
    const s = sandbox()
    const r = await run(['hook-handler', '--provider', 'cursor', '--event', 'beforeSubmitPrompt'], s.env, '{ not json')
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ continue: true })
  })

  it('beforeSubmitPrompt still answers {"continue":true} and exits 0 when the store cannot be written', async () => {
    const s = sandbox()
    // The store path sits under a regular file, so every mkdir/append fails (ENOTDIR), whatever user runs the test.
    const blocker = join(s.home, 'blocker')
    writeFileSync(blocker, 'x')
    const env = { ...s.env, TOKENTRACKER_TIMELINE_DIR: join(blocker, 'events'), TOKENTRACKER_INDEX_DB: join(blocker, 'index.sqlite') }
    const r = await run(['hook-handler', '--provider', 'cursor', '--event', 'beforeSubmitPrompt'], env, JSON.stringify({ conversation_id: 'c', prompt: 'p' }))
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ continue: true })
  })

  it('beforeSubmitPrompt still answers {"continue":true} and exits 0 with no usable HOME and no store override', async () => {
    const env = { PATH: process.env['PATH'] ?? '', HOME: '' }
    const r = await run(['hook-handler', '--provider', 'cursor', '--event', 'beforeSubmitPrompt'], env, JSON.stringify({ conversation_id: 'c', prompt: 'p' }))
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ continue: true })
  })

  it('other cursor events swallow capture failures and exit 0', async () => {
    const s = sandbox()
    const blocker = join(s.home, 'blocker')
    writeFileSync(blocker, 'x')
    const env = { ...s.env, TOKENTRACKER_TIMELINE_DIR: join(blocker, 'events'), TOKENTRACKER_INDEX_DB: join(blocker, 'index.sqlite') }
    const r = await run(['hook-handler', '--provider', 'cursor', '--event', 'stop'], env, 'garbage')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
  })

  it('rejects permission-gated or unknown cursor events with exit 1', async () => {
    const s = sandbox()
    for (const ev of ['beforeShellExecution', 'PreToolUse']) {
      const r = await run(['hook-handler', '--provider', 'cursor', '--event', ev], s.env, '{}')
      expect(r.code).toBe(1)
    }
    expect(storedEvents(s.events)).toEqual([])
  })

  it('rejects an unknown provider with exit 1', async () => {
    const s = sandbox()
    const r = await run(['hook-handler', '--provider', 'vscode', '--event', 'stop'], s.env, '{}')
    expect(r.code).toBe(1)
  })
})

describe('hook-handler Claude path is unchanged', () => {
  const claudePayload = JSON.stringify({ session_id: 'sess-1', cwd: '/Users/dev/proj', tool_name: 'Read', tool_input: { file_path: '/a' } })

  it('default provider and --provider claude store the same Claude event and print nothing', async () => {
    for (const args of [['--event', 'PreToolUse'], ['--provider', 'claude', '--event', 'PreToolUse']]) {
      const s = sandbox()
      const r = await run(['hook-handler', ...args], s.env, claudePayload)
      expect(r.code).toBe(0)
      expect(r.stdout).toBe('')
      const stored = storedEvents(s.events)
      expect(stored.map((e) => e.file)).toEqual(['-Users-dev-proj__sess-1.jsonl'])
      expect(stored[0]!.event).toMatchObject({ sessionId: 'sess-1', hookType: 'PreToolUse', toolName: 'Read' })
    }
  })

  it('a Cursor event name without --provider cursor is still rejected with exit 1', async () => {
    const s = sandbox()
    const r = await run(['hook-handler', '--event', 'afterShellExecution'], s.env, shellPayload)
    expect(r.code).toBe(1)
  })
})

describe('init-hooks --provider cursor (CLI)', () => {
  it('installs into ~/.cursor/hooks.json, is idempotent, and the installed command captures a payload', async () => {
    const s = sandbox()
    const first = await run(['init-hooks', '--provider', 'cursor'], s.env)
    expect(first.code).toBe(0)
    const hooksPath = join(s.home, '.cursor', 'hooks.json')
    expect(first.stdout).toContain(hooksPath)
    const file = JSON.parse(readFileSync(hooksPath, 'utf8'))
    expect(file.version).toBe(1)
    expect(Object.keys(file.hooks)).toEqual([...CURSOR_HOOK_EVENTS])
    expect(file.hooks.afterShellExecution).toEqual([{ command: `"${process.execPath}" "${bundle}" hook-handler --provider cursor --event afterShellExecution`, timeout: 5 }])
    expect(existsSync(join(s.home, '.cursor', 'settings.json'))).toBe(false)
    expect(existsSync(join(s.home, '.claude'))).toBe(false)

    const second = await run(['init-hooks', '--provider', 'cursor'], s.env)
    expect(second.stdout).toContain('already present')
    expect(JSON.parse(readFileSync(hooksPath, 'utf8'))).toEqual(file)

    // Run the installed command line through a shell, the way Cursor does.
    const command = file.hooks.afterShellExecution[0].command as string
    const r = spawnSync(command, { shell: true, input: shellPayload, env: s.env, encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(storedEvents(s.events).map((e) => e.event)).toMatchObject([{ sessionId: 'cursor-conv-1', toolName: 'Bash' }])
  })

  it('--scope project writes ./.cursor/hooks.json and --uninstall removes our entries only', async () => {
    const s = sandbox()
    const proj = join(s.home, 'proj')
    mkdirSync(join(proj, '.cursor'), { recursive: true })
    writeFileSync(join(proj, '.cursor', 'hooks.json'), JSON.stringify({ version: 1, hooks: { stop: [{ command: './notify.sh' }] } }))
    const install = await run(['init-hooks', '--provider', 'cursor', '--scope', 'project', '--command', 'tokentracker'], s.env, '', proj)
    expect(install.code).toBe(0)
    const file = JSON.parse(readFileSync(join(proj, '.cursor', 'hooks.json'), 'utf8'))
    expect(file.hooks.stop).toEqual([{ command: './notify.sh' }, { command: 'tokentracker hook-handler --provider cursor --event stop', timeout: 5 }])
    const un = await run(['init-hooks', '--provider', 'cursor', '--scope', 'project', '--uninstall'], s.env, '', proj)
    expect(un.code).toBe(0)
    expect(un.stdout).toContain('removed tokentracker hooks')
    expect(JSON.parse(readFileSync(join(proj, '.cursor', 'hooks.json'), 'utf8'))).toEqual({ version: 1, hooks: { stop: [{ command: './notify.sh' }] } })
  })

  it('without --provider still installs Claude hooks into ~/.claude/settings.json', async () => {
    const s = sandbox()
    const r = await run(['init-hooks'], s.env)
    expect(r.code).toBe(0)
    const settings = JSON.parse(readFileSync(join(s.home, '.claude', 'settings.json'), 'utf8'))
    expect(Object.keys(settings.hooks)).toEqual([...CLAUDE_HOOK_EVENTS])
    expect(existsSync(join(s.home, '.cursor'))).toBe(false)
  })
})

describe('hook-handler --provider cursor with a stdin that is never closed', () => {
  it('stops waiting after the bound and exits 0 instead of holding up Cursor', async () => {
    const { env } = sandbox()
    const started = Date.now()
    const result = await new Promise<Run>((res, rej) => {
      const child = spawn(process.execPath, [bundle, 'hook-handler', '--provider', 'cursor', '--event', 'stop'], { env, cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
      child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
      child.on('error', rej)
      child.on('close', (code) => res({ code, stdout, stderr }))
      child.stdin.write('{"conversation_id":"c-open"') // never ended
    })
    expect(result.code).toBe(0)
    expect(Date.now() - started).toBeLessThan(10_000)
  }, 20_000)
})
