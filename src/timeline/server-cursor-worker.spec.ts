import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { request, type Server } from 'node:http'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// The Token Tracker route with a Cursor parse that blocks its thread (a CPU spin or a crash). The parse runs in
// a real worker thread, so the server's own event loop must stay responsive, and every worker failure must end
// as a normal answer with a Cursor diagnostic, never a hang. No real Cursor database is touched: HOME is a temp
// dir and the "database" is a stub file the injected worker scripts never open.

const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'TOKENTRACKER_RECAP_CLI', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let listen: typeof import('./server.js').listen
let createWorkerRunner: typeof import('../providers/cursor-worker-runner.js').createWorkerRunner
let setCursorRunnerForTesting: typeof import('../providers/cursor-worker-runner.js').setCursorRunnerForTesting
let clearSessionCache: typeof import('../parser/providers.js').clearSessionCache
let resetCursorStateForTesting: typeof import('../parser/providers.js').resetCursorStateForTesting
let setCursorRefreshTimingForTesting: typeof import('../parser/providers.js').setCursorRefreshTimingForTesting
let cursorDb = ''
let workersDir = ''
let servers: Server[] = []

const SPIN_MS = 2000
const WORKERS: Record<string, string> = {
  ok: "import {parentPort} from 'node:worker_threads'; parentPort.postMessage({type:'result', result:{status:'ok', calls:[]}})",
  // the parse spins (a synchronous busy loop, like a sync sqlite read); diagnostics return at once
  spin2s: `import {parentPort, workerData} from 'node:worker_threads'
if (workerData.kind === 'parse') { const t = Date.now(); while (Date.now() - t < ${SPIN_MS}) {} }
parentPort.postMessage({type:'result', result:{status:'ok', calls:[]}})`,
  spinForever: `import {parentPort, workerData} from 'node:worker_threads'
if (workerData.kind === 'parse') { for (;;) {} }
parentPort.postMessage({type:'result', result:{status:'ok', calls:[]}})`,
  throws: "import {workerData} from 'node:worker_threads'; if (workerData.kind === 'parse') throw new Error('worker blew up'); ",
  exit3: "import {workerData} from 'node:worker_threads'; if (workerData.kind === 'parse') process.exit(3)",
  oom: "import {workerData} from 'node:worker_threads'; if (workerData.kind === 'parse') { const keep = []; for (;;) keep.push(new Array(250000).fill(7)) }",
}

function get(port: number, path: string): Promise<{ status: number; body: string; ms: number }> {
  const t0 = Date.now()
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, ms: Date.now() - t0 }))
    })
    req.on('error', reject)
    req.end()
  })
}

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

const worker = (name: string) => pathToFileURL(join(workersDir, `${name}.mjs`))

async function start(): Promise<number> {
  const l = await listen(0)
  servers.push(l.server)
  return l.port
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  const home = mkTmp('tt-cw-home-')
  process.env['HOME'] = home
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-cw-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-cw-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-cw-claude-')
  process.env['TOKENTRACKER_WORKLOG_FILE'] = join(mkTmp('tt-cw-log-'), 'events.jsonl')
  process.env['TOKENTRACKER_RECAP_CLI'] = 'off'
  isolateDataPathEnv(mkTmp)
  // models.ts reads <TOKENTRACKER_CACHE_DIR>/litellm-pricing.json and would otherwise fetch LiteLLM.
  mkdirSync(process.env['TOKENTRACKER_CACHE_DIR'] as string, { recursive: true })
  writeFileSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'litellm-pricing.json'), JSON.stringify({ timestamp: Date.now(), data: {} }))
  workersDir = mkTmp('tt-cw-workers-')
  for (const [n, src] of Object.entries(WORKERS)) writeFileSync(join(workersDir, `${n}.mjs`), src)

  // Providers resolve homedir() at import time: import only after the isolation above.
  ;({ listen } = await import('./server.js'))
  ;({ createWorkerRunner, setCursorRunnerForTesting } = await import('../providers/cursor-worker-runner.js'))
  ;({ clearSessionCache, resetCursorStateForTesting, setCursorRefreshTimingForTesting } = await import('../parser/providers.js'))
  const { getCursorDbPath } = await import('../providers/cursor.js')
  cursorDb = getCursorDbPath()
  mkdirSync(dirname(cursorDb), { recursive: true })
  writeFileSync(cursorDb, 'stub: the injected workers never open it')
})

beforeEach(() => {
  // These specs are about the worker and the server, not the cold-start grace or the failure backoff (own specs):
  // a request waits for the parse, and every test starts with no remembered Cursor state.
  setCursorRefreshTimingForTesting({ graceMs: 120_000, backoffMs: 0, backoffMaxMs: 0 })
})

afterEach(async () => {
  setCursorRunnerForTesting(null)
  setCursorRefreshTimingForTesting(null)
  clearSessionCache()
  resetCursorStateForTesting()
  rmSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'cursor-results.json'), { force: true })
  for (const s of servers) {
    s.closeAllConnections()
    await new Promise<void>((r) => s.close(() => r()))
  }
  servers = []
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('server stays responsive while a Cursor parse blocks its thread', () => {
  it('GET / and the event loop stay under 250 ms while /api/tracker.json waits on a 2 s spinning worker', async () => {
    const runner = createWorkerRunner({ workerUrl: worker('spin2s'), timeoutMs: 30_000 })
    setCursorRunnerForTesting(runner)
    const port = await start()
    const lag = monitorEventLoopDelay({ resolution: 10 })
    lag.enable()
    const t0 = Date.now()
    const tracker = get(port, '/api/tracker.json?period=week&provider=cursor')
    let tickerDone = false
    void tracker.finally(() => { tickerDone = true })
    const latencies: number[] = []
    while (!tickerDone) {
      latencies.push((await get(port, '/')).ms)
      await new Promise((r) => setTimeout(r, 40))
    }
    lag.disable()
    const res = await tracker
    expect(res.status).toBe(200)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(SPIN_MS - 100) // the parse really took the spin time
    expect(latencies.length).toBeGreaterThan(10)
    expect(Math.max(...latencies)).toBeLessThan(250)
    expect(lag.max / 1e6).toBeLessThan(250)
    expect(JSON.parse(res.body).providerDiagnostics).toEqual({ reason: 'ok', dbPath: cursorDb })
    for (let i = 0; i < 200 && runner.activeWorkers() > 0; i++) await new Promise((r) => setTimeout(r, 25)) // the thread exits right after the run settled
    expect(runner.activeWorkers()).toBe(0)
  }, 30_000)
})

describe('a failing Cursor worker is a provider error, never a hang', () => {
  const cases: Array<[string, string, RegExp, number?]> = [
    ['throws', 'throws', /worker blew up/],
    ['exits non-zero', 'exit3', /exited with code 3/],
    ['times out (sync spin)', 'spinForever', /timed out after 400 ms/],
  ]
  for (const [label, file, message] of cases) {
    it(`${label}: tracker answers 200 with a parse-failed diagnostic and / still answers`, async () => {
      setCursorRunnerForTesting(createWorkerRunner({ workerUrl: worker(file), timeoutMs: 400 }))
      const port = await start()
      const t0 = Date.now()
      const res = await get(port, '/api/tracker.json?period=week&provider=cursor')
      expect(Date.now() - t0).toBeLessThan(10_000)
      expect(res.status).toBe(200)
      const body = JSON.parse(res.body)
      expect(body.providerDiagnostics.reason).toBe('parse-failed')
      expect(body.providerDiagnostics.message).toMatch(message)
      expect((await get(port, '/')).status).toBe(200)
      const all = await get(port, '/api/tracker.json?period=week&provider=all')
      expect(all.status).toBe(200)
      expect(JSON.parse(all.body).providerDiagnostics?.reason).toBe('parse-failed')
      // another provider's page does not carry Cursor's failure
      expect(JSON.parse((await get(port, '/api/tracker.json?period=week&provider=claude')).body).providerDiagnostics).toBeUndefined()
    })
  }

  it('hits the worker memory limit: tracker answers 200 with a parse-failed diagnostic', async () => {
    setCursorRunnerForTesting(createWorkerRunner({ workerUrl: worker('oom'), timeoutMs: 30_000, resourceLimits: { maxOldGenerationSizeMb: 24 } }))
    const port = await start()
    const res = await get(port, '/api/tracker.json?period=week&provider=cursor')
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body).providerDiagnostics.reason).toBe('parse-failed')
    expect((await get(port, '/')).status).toBe(200)
  }, 40_000)
})

describe('a cold Cursor does not hold up the tracker route', () => {
  it('answers the all filter at once with providerDiagnostics.reason loading, and the next request after completion is clean', async () => {
    setCursorRefreshTimingForTesting({ graceMs: 50, backoffMs: 0, backoffMaxMs: 0 })
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    setCursorRunnerForTesting(async (req) => {
      if (req.kind === 'parse') await gate
      return { status: 'ok', calls: [] }
    })
    const port = await start()
    const t0 = Date.now()
    const first = await get(port, '/api/tracker.json?period=week&provider=all')
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(first.status).toBe(200)
    expect(JSON.parse(first.body).providerDiagnostics).toMatchObject({ reason: 'loading' })
    const cursorOnly = await get(port, '/api/tracker.json?period=week&provider=cursor')
    expect(JSON.parse(cursorOnly.body).providerDiagnostics).toMatchObject({ reason: 'loading' })
    release()
    await new Promise((r) => setTimeout(r, 200))
    const next = await get(port, '/api/tracker.json?period=week&provider=all')
    expect(JSON.parse(next.body).providerDiagnostics).toBeUndefined()
  })
})

describe('closing the server terminates a running worker', () => {
  it('server close aborts the in-flight parse: no worker is left and no failure is recorded', async () => {
    // A clean slate first: one successful parse clears the failure the previous tests left behind.
    setCursorRunnerForTesting(createWorkerRunner({ workerUrl: worker('ok') }))
    const port = await start()
    expect(JSON.parse((await get(port, '/api/tracker.json?period=week&provider=cursor')).body).providerDiagnostics.reason).toBe('ok')
    clearSessionCache()
    resetCursorStateForTesting()
    rmSync(join(process.env['TOKENTRACKER_CACHE_DIR'] as string, 'cursor-results.json'), { force: true })

    const runner = createWorkerRunner({ workerUrl: worker('spinForever'), timeoutMs: 120_000 })
    setCursorRunnerForTesting(runner)
    const pending = get(port, '/api/tracker.json?period=week&provider=cursor').then(() => 'answered', () => 'dropped')
    for (let i = 0; i < 100 && runner.activeWorkers() === 0; i++) await new Promise((r) => setTimeout(r, 25))
    expect(runner.activeWorkers()).toBe(1)

    const server = servers[0]
    const closed = new Promise<void>((r) => server.close(() => r()))
    server.closeAllConnections()
    await closed
    for (let i = 0; i < 100 && runner.activeWorkers() > 0; i++) await new Promise((r) => setTimeout(r, 25))
    expect(runner.activeWorkers()).toBe(0)
    await pending
    servers = []

    const { getCursorDiagnostics } = await import('../providers/cursor.js')
    ;(await import('../providers/cursor-flight.js')).reopenCursorParsing() // the closed server shut Cursor parsing down for good
    expect((await getCursorDiagnostics(cursorDb, { runner: async () => ({ status: 'ok', calls: [] }) })).reason).toBe('ok')
  }, 30_000)
})
