import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// A recap group is detached, so a terminal Ctrl-C no longer reaches it: a process that exits while a run is live must
// kill the group itself (the lazily registered 'exit' hook). The host is bundled like timeline/server-sigint.spec.ts
// and calls process.exit(0) while the fake CLI (with its `sleep 300` grandchild) is still running.

const src = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkgRoot = join(src, '..')
let dir = ''
let host = ''
let fakeCli = ''

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await sleep(10)
  }
  return cond()
}
const readPid = (name: string): number => Number(readFileSync(join(dir, name), 'utf8').trim())
function kill(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tt-recap-exit-'))
  fakeCli = join(dir, 'fake-cli')
  writeFileSync(fakeCli, `#!/bin/sh\nsleep 300 &\necho $! > "${dir}/gc.pid"\nsleep 300\n`)
  chmodSync(fakeCli, 0o755)
  host = join(dir, 'host.mjs')
  const esbuild = createRequire(import.meta.url)(join(pkgRoot, 'node_modules', 'esbuild')) as typeof import('esbuild')
  esbuild.buildSync({
    stdin: {
      contents: `import { nodeRecapExec } from './worklog/recap-exec.js'
import { existsSync, writeFileSync } from 'node:fs'
const [fake, dir, mode] = process.argv.slice(2)
const h = nodeRecapExec(fake, [], { cwd: dir, timeout: 60000, maxBuffer: 65536, encoding: 'utf8', windowsHide: true, killSignal: 'SIGKILL' }, () => {})
writeFileSync(dir + '/fake.pid', String(h.pid))
const t = setInterval(() => {
  if (!existsSync(dir + '/gc.pid')) return
  if (mode === 'throw') throw new Error('boom')
  if (mode === 'reject') Promise.reject(new Error('boom'))
  else process.exit(0)
}, 10)
setTimeout(() => { clearInterval(t); process.exit(7) }, 5000)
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
    logLevel: 'silent',
  })
}, 60_000)

afterAll(() => {
  // Only pids this spec's own fake wrote, and only the const mkdtemp dir it created.
  for (const f of ['fake.pid', 'gc.pid']) if (existsSync(join(dir, f))) kill(readPid(f))
  rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('a process that ends with a recap run live', () => {
  // exit: process.exit(0); throw: an uncaught exception; reject: an unhandled rejection. All run the 'exit' event.
  it.each([['exit', 0], ['throw', 1], ['reject', 1]] as const)('%s kills a running recap group', async (mode, expectedCode) => {
    rmSync(join(dir, 'gc.pid'), { force: true })
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [host, fakeCli, dir, mode], { stdio: 'ignore' })
      child.once('error', reject)
      child.once('exit', (c) => resolve(c))
    })
    expect(code).toBe(expectedCode)
    const fake = readPid('fake.pid')
    const gc = readPid('gc.pid')
    expect(Number.isInteger(fake) && fake > 1).toBe(true)
    expect(Number.isInteger(gc) && gc > 1).toBe(true)
    expect(await until(() => !alive(fake))).toBe(true)
    expect(await until(() => !alive(gc))).toBe(true)
  })
})
