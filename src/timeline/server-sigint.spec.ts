import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { get } from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'
import { openRawDb } from '../__fixtures__/raw-sqlite.js'

// End to end: a real `serve` process (real server, real shutdown handlers, real worker runner) whose Cursor worker
// sits inside a long NATIVE node:sqlite query when SIGINT arrives. terminate() cannot interrupt that call and
// process.exit() would wait for it (measured: tens of seconds), so the shutdown must not wait for the thread.

const src = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkgRoot = join(src, '..')
const made: string[] = []
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_RECAP_CLI', ...DATA_PATH_ENV_KEYS] as const
let driver = ''
let cursorDbPath = ''
let slowWorker = ''
let startedFile = ''
let env: NodeJS.ProcessEnv = {}
let child: ChildProcess | undefined

const mkTmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  const home = mkTmp('tt-sigint-home-')
  process.env['HOME'] = home
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-sigint-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-sigint-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-sigint-claude-')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-sigint-log-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)
  mkdirSync(process.env['TOKENTRACKER_CACHE_DIR'] as string, { recursive: true })
  writeFileSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'litellm-pricing.json'), JSON.stringify({ timestamp: Date.now(), data: {} }))
  const { getCursorDbPath } = await import('../providers/cursor.js')
  cursorDbPath = getCursorDbPath()
  mkdirSync(dirname(cursorDbPath), { recursive: true })
  writeFileSync(cursorDbPath, 'stub: the slow worker never opens it')
  env = { ...process.env, FORCE_COLOR: '0' }
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }

  const dir = mkTmp('tt-sigint-run-')
  startedFile = join(dir, 'started')
  slowWorker = join(dir, 'slow.mjs')
  writeFileSync(slowWorker, `import {DatabaseSync} from 'node:sqlite'
import {parentPort, workerData} from 'node:worker_threads'
import {writeFileSync} from 'node:fs'
if (workerData.kind === 'diagnose') { parentPort.postMessage({type:'result', result:{status:'ok', calls:[]}}) }
else {
  const db = new DatabaseSync(':memory:')
  writeFileSync(process.env.TT_STARTED_FILE, 'x')
  db.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<400000000) SELECT count(*) FROM c').get()
}
`)
  driver = join(dir, 'driver.mjs')
  const esbuild = createRequire(import.meta.url)(join(pkgRoot, 'node_modules', 'esbuild')) as typeof import('esbuild')
  esbuild.buildSync({
    stdin: {
      contents: `import { listen } from './timeline/server.js'
import { installShutdownHandlers } from './commands/serve.js'
import { createWorkerRunner, setCursorRunnerForTesting } from './providers/cursor-worker-runner.js'
setCursorRunnerForTesting(createWorkerRunner({ workerUrl: new URL(process.env.TT_SLOW_WORKER), timeoutMs: 600000 }))
const { port, server } = await listen(0)
installShutdownHandlers(server)
console.log('PORT ' + port)
`,
      resolveDir: src,
      loader: 'ts',
    },
    outfile: driver,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:*'],
    banner: { js: "import { createRequire as __cjsCreateRequire } from 'module'; const require = __cjsCreateRequire(import.meta.url);" },
    alias: { 'react-devtools-core': join(src, '__stubs__', 'react-devtools-core.js') },
    logLevel: 'silent',
  })
}, 60_000)

afterAll(() => {
  if (child && child.exitCode === null) child.kill('SIGKILL')
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('serve shutdown while the Cursor worker is inside a long native query', () => {
  it('exits within 4 s of SIGINT instead of waiting for the query', async () => {
    child = spawn(process.execPath, [driver], {
      env: { ...env, TT_SLOW_WORKER: pathToFileURL(slowWorker).href, TT_STARTED_FILE: startedFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const proc = child
    let out = ''
    let err = ''
    proc.stdout!.on('data', (c: Buffer) => { out += c.toString() })
    proc.stderr!.on('data', (c: Buffer) => { err += c.toString() })
    const exited = new Promise<{ code: number | null; signal: string | null; at: number }>((resolve) => {
      proc.on('exit', (code, signal) => resolve({ code, signal, at: Date.now() }))
    })

    for (let i = 0; i < 400 && !/PORT \d+/.test(out); i++) await new Promise((r) => setTimeout(r, 50))
    const port = Number(/PORT (\d+)/.exec(out)?.[1])
    expect(port, `server did not start: ${err}`).toBeGreaterThan(0)

    // start a Cursor parse that will sit inside the native query
    const req = get({ host: '127.0.0.1', port, path: '/api/tracker.json?period=week&provider=cursor' }, (res) => { res.resume() })
    req.on('error', () => undefined)
    for (let i = 0; i < 200 && !existsSync(startedFile); i++) await new Promise((r) => setTimeout(r, 50))
    expect(existsSync(startedFile)).toBe(true)
    await new Promise((r) => setTimeout(r, 300)) // well inside the query

    const t0 = Date.now()
    proc.kill('SIGINT')
    const res = await exited
    expect(res.at - t0, `exit took too long (code ${res.code}, signal ${res.signal}): ${err.slice(-300)}`).toBeLessThan(4000)
  }, 60_000)
})

// A worker that reads in short native pieces (like the bounded page reads), so terminate() can stop it between
// them. Each start is recorded: after a shutdown no further worker may start.
const PAGER = `import {DatabaseSync} from 'node:sqlite'
import {parentPort, workerData} from 'node:worker_threads'
import {appendFileSync} from 'node:fs'
if (workerData.kind === 'diagnose') { parentPort.postMessage({type:'result', result:{status:'ok', calls:[]}}) }
else {
  appendFileSync(process.env.TT_STARTS_FILE, 'x\\n')
  const db = new DatabaseSync(':memory:')
  for (;;) {
    db.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<300000) SELECT count(*) FROM c').get()
    await new Promise((r) => setImmediate(r))
  }
}
`

type Run = { code: number | null; signal: string | null; ms: number; starts: number; err: string }

async function scenario(paths: string[], signals: Array<[NodeJS.Signals, number]>): Promise<Run> {
  const dir = mkTmp('tt-sigint-pager-')
  const pager = join(dir, 'pager.mjs')
  const starts = join(dir, 'starts')
  writeFileSync(pager, PAGER)
  appendFileSync(starts, '')
  const proc = spawn(process.execPath, [driver], {
    env: { ...env, TT_SLOW_WORKER: pathToFileURL(pager).href, TT_STARTS_FILE: starts },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child = proc
  let out = ''
  let err = ''
  proc.stdout!.on('data', (c: Buffer) => { out += c.toString() })
  proc.stderr!.on('data', (c: Buffer) => { err += c.toString() })
  const exited = new Promise<{ code: number | null; signal: string | null; at: number }>((resolve) => {
    proc.on('exit', (code, signal) => resolve({ code, signal, at: Date.now() }))
  })
  for (let i = 0; i < 400 && !/PORT \d+/.test(out); i++) await new Promise((r) => setTimeout(r, 50))
  const port = Number(/PORT (\d+)/.exec(out)?.[1])
  expect(port, `server did not start: ${err}`).toBeGreaterThan(0)
  for (const path of paths) {
    const req = get({ host: '127.0.0.1', port, path }, (res) => { res.resume() })
    req.on('error', () => undefined)
  }
  if (paths.length > 0) {
    for (let i = 0; i < 200 && readFileSync(starts, 'utf8') === ''; i++) await new Promise((r) => setTimeout(r, 50))
    expect(readFileSync(starts, 'utf8')).not.toBe('')
    await new Promise((r) => setTimeout(r, 400)) // the second request is queued behind the running parse
  }
  const t0 = Date.now()
  for (const [sig, wait] of signals) {
    if (wait) await new Promise((r) => setTimeout(r, wait))
    if (proc.exitCode === null) proc.kill(sig)
  }
  const res = await exited
  return { code: res.code, signal: res.signal, ms: res.at - t0, starts: readFileSync(starts, 'utf8').split('\n').filter(Boolean).length, err }
}

const TWO_PERIODS = ['/api/tracker.json?period=week&provider=cursor', '/api/tracker.json?period=all&provider=cursor']

describe('shutdown is permanent: a queued refresh never starts a worker after the server closed', () => {
  const cases: Array<[string, Array<[NodeJS.Signals, number]>]> = [
    ['SIGINT', [['SIGINT', 0]]],
    ['SIGTERM', [['SIGTERM', 0]]],
    ['a double SIGINT', [['SIGINT', 0], ['SIGINT', 100]]],
    ['SIGINT then SIGTERM', [['SIGINT', 0], ['SIGTERM', 100]]],
  ]
  for (const [name, signals] of cases) {
    it(`two queued cold periods and ${name}: exits 0 within 2 s (no kill, 137) and only one worker ever started`, async () => {
      const r = await scenario(TWO_PERIODS, signals)
      expect({ code: r.code, signal: r.signal, starts: r.starts }, r.err.slice(-300)).toEqual({ code: 0, signal: null, starts: 1 })
      expect(r.ms).toBeLessThan(2000)
    }, 60_000)
  }

  it('an idle server exits 0 at once', async () => {
    const r = await scenario([], [['SIGINT', 0]])
    expect({ code: r.code, signal: r.signal, starts: r.starts }, r.err.slice(-300)).toEqual({ code: 0, signal: null, starts: 0 })
    expect(r.ms).toBeLessThan(1500)
  }, 60_000)
})

describe('serve shutdown with the REAL worker reading a large Cursor database', () => {
  // 400k small rows plus 100 rows holding a huge JSON array: the parse runs for seconds, in short bounded steps.
  it('SIGINT while the parse is running exits 0 promptly: no kill (137), no wait for the parse', async () => {
    const dir = mkTmp('tt-sigint-real-')
    const workerFile = join(dir, 'cursor-worker.mjs')
    const { buildCursorWorker } = createRequire(import.meta.url)(join(pkgRoot, 'build-cursor-worker.cjs')) as { buildCursorWorker(root: string, out: string): unknown }
    buildCursorWorker(pkgRoot, workerFile)

    rmSync(cursorDbPath, { force: true })
    const raw = openRawDb(cursorDbPath)
    raw.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    const ins = raw.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
    const head = (i: number) => ({ type: 2, conversationId: 'c' + (i % 50), createdAt: '2020-01-01T00:00:00.000Z', tokenCount: { inputTokens: 5, outputTokens: 1 }, text: 't' })
    const huge = '[' + Array.from({ length: 300_000 }, (_, i) => '{"k":' + (i % 10) + '}').join(',') + ']'
    raw.exec('BEGIN')
    for (let i = 0; i < 400_000; i++) {
      const key = 'bubbleId:c' + (i % 50) + ':' + String(i).padStart(7, '0')
      if (i % 4000 === 0) ins.run(key, JSON.stringify(head(i)).slice(0, -1) + ',"pad":' + huge + '}')
      else ins.run(key, JSON.stringify(head(i)))
    }
    raw.exec('COMMIT')
    raw.close()

    const proc = spawn(process.execPath, [driver], {
      env: { ...env, TT_SLOW_WORKER: pathToFileURL(workerFile).href },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child = proc
    let out = ''
    let err = ''
    proc.stdout!.on('data', (c: Buffer) => { out += c.toString() })
    proc.stderr!.on('data', (c: Buffer) => { err += c.toString() })
    const exited = new Promise<{ code: number | null; signal: string | null; at: number }>((resolve) => {
      proc.on('exit', (code, signal) => resolve({ code, signal, at: Date.now() }))
    })
    for (let i = 0; i < 400 && !/PORT \d+/.test(out); i++) await new Promise((r) => setTimeout(r, 50))
    const port = Number(/PORT (\d+)/.exec(out)?.[1])
    expect(port, `server did not start: ${err}`).toBeGreaterThan(0)

    const status = (): Promise<string> => new Promise((resolve) => {
      get({ host: '127.0.0.1', port, path: '/api/tracker.json?period=week&provider=cursor' }, (res) => {
        let body = ''
        res.on('data', (c: Buffer) => { body += c.toString() })
        res.on('end', () => resolve((JSON.parse(body) as { providerDiagnostics?: { reason?: string } }).providerDiagnostics?.reason ?? 'none'))
      }).on('error', () => resolve('error'))
    })
    expect(await status()).toBe('loading') // answered at once, the parse runs in the worker
    await new Promise((r) => setTimeout(r, 500))
    expect(await status(), 'the parse finished before the SIGINT: the fixture is too small for this machine').toBe('loading')

    const t0 = Date.now()
    proc.kill('SIGINT')
    const res = await exited
    expect({ code: res.code, signal: res.signal }, err.slice(-300)).toEqual({ code: 0, signal: null })
    expect(res.at - t0).toBeLessThan(1500)
  }, 120_000)
})
