import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

// The real command code in a real child process whose stderr reader is gone before the first write: the entry is
// durable, so the documented exit code (0 / 2) must survive the asynchronous EPIPE that Node raises on process.stderr.
const root = mkdtempSync(join(tmpdir(), 'tt-logpipe-'))
const bundle = join(root, 'entry.mjs')

beforeAll(async () => {
  const logTs = resolve(__dirname, 'log.ts').replace(/\\/g, '/')
  await build({
    stdin: {
      contents: `import { runLogStart, runLogReport } from '${logTs}'
const [mode, store] = process.argv.slice(2)
await new Promise((r) => setTimeout(r, 300))
process.exitCode = mode === 'start'
  ? await runLogStart({ title: 'password=hunter2', projectPath: '/tmp', store })
  : await runLogReport({ taskId: 'unknown_task', summary: 's', projectPath: '/tmp', store })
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

function run(mode: string, store: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((res, rej) => {
    const env = { PATH: process.env['PATH'] ?? '', HOME: root, TOKENTRACKER_CONFIG_DIR: join(root, 'cfg'), TOKENTRACKER_CACHE_DIR: join(root, 'cache') }
    const child = spawn(process.execPath, [bundle, mode, store], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.destroy() // the reader is closed before the child writes (the child waits 300 ms)
    child.on('error', rej)
    child.on('close', (code) => res({ code, stdout }))
  })
}

describe('log CLI with stderr piped to a closed reader', () => {
  it('a success that prints a note exits 0 and the entry is written', async () => {
    const store = join(root, 'a', 'events.jsonl')
    const r = await run('start', store)
    expect(r.code).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({ store })
  }, 30_000)

  it('an unknown task exits 2', async () => {
    writeFileSync(join(root, 'empty.jsonl'), '')
    expect((await run('report', join(root, 'empty.jsonl'))).code).toBe(2)
  }, 30_000)
})
