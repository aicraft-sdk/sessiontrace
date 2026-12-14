import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FIXTURE_CLAUDE_DIR } from '../__fixtures__/worklog/fixture-deps.js'

// A recap run is a detached process group, so a terminal close (SIGHUP), Ctrl-C or SIGTERM no longer reaches it by
// itself. End to end: a real `serve` host (real server, real shutdown handlers, real recap queue and executor) with a
// FAKE `claude` on PATH that starts a `sleep` grandchild; the signal arrives while the run is live. The fake and its
// grandchild must be dead and the host must have exited cleanly. SIGKILL of the host is NOT covered (documented).

const src = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkgRoot = join(src, '..')
const made: string[] = []
let host = ''
const spawned: number[] = []

const mkTmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await sleep(25)
  }
  return cond()
}
/** SIGKILL for a pid this spec started, and for the group it leads (the fake is a group leader); integers > 1 only. */
function kill(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return
  for (const target of [pid, -pid]) {
    try {
      process.kill(target, 'SIGKILL')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
    }
  }
}

beforeAll(() => {
  const dir = mkTmp('tt-recap-sig-host-')
  host = join(dir, 'host.mjs')
  const esbuild = createRequire(import.meta.url)(join(pkgRoot, 'node_modules', 'esbuild')) as typeof import('esbuild')
  esbuild.buildSync({
    stdin: {
      contents: `import { listen } from './timeline/server.js'
import { installShutdownHandlers } from './commands/serve.js'
const { port, server } = await listen(0)
installShutdownHandlers(server)
console.log('PORT ' + port)
`,
      resolveDir: src,
      loader: 'ts',
    },
    outfile: host,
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
  for (const pid of spawned) kill(pid)
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

async function scenario(signal: NodeJS.Signals): Promise<{ code: number | null; exitedBy: string | null; hostGoneMs: number; fakeDead: boolean; gcDead: boolean; err: string }> {
  const bin = mkTmp('tt-recap-sig-bin-')
  const fakePath = join(bin, 'claude')
  writeFileSync(fakePath, `#!/bin/sh\necho $$ > "${bin}/fake.pid"\nsleep 300 &\necho $! > "${bin}/gc.pid"\nsleep 300\n`)
  chmodSync(fakePath, 0o755)
  const home = mkTmp('tt-recap-sig-home-')
  const cache = mkTmp('tt-recap-sig-cache-')
  mkdirSync(join(cache, 'x'), { recursive: true })
  // A bare environment: only what the host needs, every data path points into throwaway directories or the fixture.
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
    HOME: home,
    TOKENTRACKER_CACHE_DIR: cache,
    TOKENTRACKER_CONFIG_DIR: mkTmp('tt-recap-sig-config-'),
    CLAUDE_CONFIG_DIR: FIXTURE_CLAUDE_DIR,
    TOKENTRACKER_WORKLOG_FILE: join(mkTmp('tt-recap-sig-log-'), 'events.jsonl'),
    TOKENTRACKER_RECAP_CLI: 'claude',
    FORCE_COLOR: '0',
  }
  const proc = spawn(process.execPath, [host], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  if (proc.pid) spawned.push(proc.pid)
  let out = ''
  let err = ''
  proc.stdout.on('data', (c: Buffer) => { out += c.toString() })
  proc.stderr.on('data', (c: Buffer) => { err += c.toString() })
  const exited = new Promise<{ code: number | null; signal: string | null; at: number }>((resolve) => {
    proc.on('exit', (code, sig) => resolve({ code, signal: sig, at: Date.now() }))
  })
  await until(() => /PORT \d+/.test(out), 20_000)
  const port = Number(/PORT (\d+)/.exec(out)?.[1])
  expect(port, `host did not start: ${err}`).toBeGreaterThan(0)
  // Poll the finished day until the recap run starts (the first answers may wait for the index to settle).
  const started = await until(() => {
    get({ host: '127.0.0.1', port, path: '/api/worklog/day.json?date=2026-09-30' }, (res) => { res.resume() }).on('error', () => undefined)
    return existsSync(join(bin, 'gc.pid')) && existsSync(join(bin, 'fake.pid')) && readFileSync(join(bin, 'gc.pid'), 'utf8').trim().length > 0
  }, 60_000)
  expect(started, `the fake claude never started: ${err.slice(-300)}`).toBe(true)
  const fake = Number(readFileSync(join(bin, 'fake.pid'), 'utf8').trim())
  const gc = Number(readFileSync(join(bin, 'gc.pid'), 'utf8').trim())
  spawned.push(fake, gc)
  expect(alive(fake) && alive(gc)).toBe(true)
  const t0 = Date.now()
  proc.kill(signal)
  const res = await Promise.race([exited, sleep(8000).then(() => null)])
  const fakeDead = await until(() => !alive(fake), 3000)
  const gcDead = await until(() => !alive(gc), 3000)
  return { code: res?.code ?? null, exitedBy: res === null ? 'still running' : res.signal, hostGoneMs: res ? res.at - t0 : -1, fakeDead, gcDead, err: err.slice(-300) }
}

describe.skipIf(process.platform === 'win32')('a recap run is killed with the server on a terminal signal', () => {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    it(`${signal}: the host exits cleanly and neither the fake claude nor its grandchild survives`, async () => {
      const r = await scenario(signal)
      expect(r.exitedBy, r.err).toBeNull()
      expect(r.code, r.err).toBe(0)
      expect(r.hostGoneMs).toBeLessThan(4000)
      expect(r.fakeDead, 'the fake claude survived').toBe(true)
      expect(r.gcDead, 'the grandchild survived').toBe(true)
    }, 120_000)
  }
})
