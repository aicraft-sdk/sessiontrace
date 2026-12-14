import { describe, it, expect, afterEach, afterAll, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRecapExec, killProcessGroup, nodeRecapExec } from './recap-exec.js'
import { runRecap, type RecapExecOptions } from './recap-cli.js'
import { createWorklogService } from './service.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// Phase 3 (Decision 9): the recap CLI runs in its own process group and the whole group dies with the run.
// Fake CLIs are `#!/bin/sh` scripts in a mkdtemp dir, called by ABSOLUTE path (never a real claude); each writes
// the pid of a `sleep 300` grandchild to a file so the spec can prove the grandchild is dead. The afterEach
// SIGKILLs only integer pids > 1 read from those files, ignoring ESRCH.

const made: string[] = []
const handlePids: number[] = []

// Idle baseline, read before any run of this file: a hook must not exist while no group is live.
const IDLE_EXIT_LISTENERS = process.listenerCount('exit')

afterEach(() => {
  vi.restoreAllMocks() // first: the cleanup below needs the real process.kill
  for (const d of made) {
    for (const f of readdirSync(d).filter((n) => n.endsWith('.pid'))) {
      const pid = Number(readFileSync(join(d, f), 'utf8').trim())
      if (Number.isInteger(pid) && pid > 1) kill(pid)
    }
  }
  for (const pid of handlePids.splice(0)) if (Number.isInteger(pid) && pid > 1) kill(pid)
})
afterAll(() => {
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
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

/** Polls up to `ms` for the condition. */
async function until(cond: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await sleep(10)
  }
  return cond()
}

const dead = (pid: number): Promise<boolean> => until(() => !alive(pid))

interface Fake { path: string; dir: string; gc: () => number }

/** A fake CLI whose body runs after it started `sleep 300 &` and wrote that pid to `gc.pid`. */
function fake(body: string): Fake {
  const dir = mkdtempSync(join(tmpdir(), 'tt-recap-exec-'))
  made.push(dir)
  const path = join(dir, 'fake-cli')
  writeFileSync(path, `#!/bin/sh\nsleep 300 &\necho $! > "${dir}/gc.pid"\n${body}\n`)
  chmodSync(path, 0o755)
  return { path, dir, gc: () => Number(readFileSync(join(dir, 'gc.pid'), 'utf8').trim()) }
}

const opts = (over: Partial<RecapExecOptions> = {}): RecapExecOptions => ({
  cwd: tmpdir(), timeout: 30_000, maxBuffer: 65536, encoding: 'utf8', windowsHide: true, killSignal: 'SIGKILL', ...over,
})

interface Done { err: Error | null; stdout: string; stderr: string; at: number; calls: number }

/** Runs the real executor; resolves once, and counts callback calls (it must be exactly one). */
function run(f: Fake | string, args: string[] = [], over: Partial<RecapExecOptions> = {}, exec = nodeRecapExec): { done: Promise<Done>; handle: { pid?: number; kill(sig?: string): unknown } } {
  let calls = 0
  let resolveDone!: (d: Done) => void
  const done = new Promise<Done>((r) => { resolveDone = r })
  const handle = exec(typeof f === 'string' ? f : f.path, args, opts(over), (err, stdout, stderr) => {
    calls++
    resolveDone({ err, stdout, stderr, at: Date.now(), calls })
  }) as { pid?: number; kill(sig?: string): unknown }
  if (handle.pid !== undefined) handlePids.push(handle.pid)
  return { done, handle }
}

const gcReady = (f: Fake): Promise<boolean> => until(() => existsSync(join(f.dir, 'gc.pid')) && readFileSync(join(f.dir, 'gc.pid'), 'utf8').trim().length > 0)

describe.skipIf(process.platform === 'win32')('the recap executor kills the whole process group', () => {
  it('timeout kills the grandchild (process group)', async () => {
    const f = fake('sleep 300')
    const { done } = run(f, [], { timeout: 1500 })
    const r = await done
    expect(r.err).toMatchObject({ killed: true, signal: 'SIGKILL' })
    expect(await dead(f.gc())).toBe(true)
  })

  it('a successful run whose grandchild holds stdout settles within 2 s and the grandchild is gone', async () => {
    const f = fake('echo "Worked on it."')
    const started = Date.now()
    const r = await run(f).done
    expect(r.err).toBeNull()
    expect(r.stdout).toBe('Worked on it.\n')
    expect(r.at - started).toBeLessThan(2000)
    expect(await dead(f.gc())).toBe(true)
  })

  it('abort kills the group', async () => {
    const f = fake('sleep 300')
    const ac = new AbortController()
    const { done } = run(f, [], { signal: ac.signal })
    expect(await gcReady(f)).toBe(true)
    ac.abort()
    const r = await done
    expect(r.err).toMatchObject({ name: 'AbortError' })
    expect(await dead(f.gc())).toBe(true)
  })

  it('maxBuffer overflow kills the group', async () => {
    const f = fake('yes | head -c 200000\nsleep 300')
    const r = await run(f, [], { maxBuffer: 1000 }).done
    expect(r.err).toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
    expect(await dead(f.gc())).toBe(true)
  })

  it('a daemonized child that stays in the group dies with the run (its stdout is detached, so the run does not wait for it)', async () => {
    const f = fake('nohup sleep 301 >/dev/null 2>&1 &\necho $! > "$(dirname "$0")/daemon.pid"\necho ok')
    const r = await run(f).done
    expect(r.err).toBeNull()
    expect(r.stdout).toBe('ok\n')
    const daemon = Number(readFileSync(join(f.dir, 'daemon.pid'), 'utf8').trim())
    expect(await dead(daemon)).toBe(true)
    expect(await dead(f.gc())).toBe(true)
  })

  it('stdout and stderr are returned as strings and a non-zero exit is an error carrying the code and stderr', async () => {
    const ok = await run(fake('echo out\necho err >&2')).done
    expect(ok).toMatchObject({ err: null, stdout: 'out\n', stderr: 'err\n', calls: 1 })
    const bad = await run(fake('echo partial\necho boom >&2\nexit 3')).done
    expect(bad.err).toMatchObject({ code: 3 })
    expect(bad.err?.message).toContain('boom')
    expect(bad.stdout).toBe('partial\n')
    expect(bad.calls).toBe(1)
  })

  it('the child stdin is closed at once: a CLI that reads stdin to the end does not wait', async () => {
    const r = await run(fake('cat > /dev/null\necho read-eof')).done
    expect(r.err).toBeNull()
    expect(r.stdout).toBe('read-eof\n')
  })

  it('a missing binary is one error (ENOENT) with no pid and no kill', async () => {
    const kill = vi.spyOn(process, 'kill')
    const { done, handle } = run(join(tmpdir(), 'tt-no-such-recap-cli'))
    expect(handle.pid).toBeUndefined()
    const r = await done
    expect(r.err).toMatchObject({ code: 'ENOENT' })
    await sleep(50)
    expect(r.calls).toBe(1)
    expect(kill.mock.calls.filter((c) => typeof c[0] === 'number' && c[0] < 0)).toEqual([])
    expect(() => handle.kill('SIGKILL')).not.toThrow()
  })

  // A helper that left the group with setsid (perl: macOS has no setsid binary) keeps the output pipes open after the CLI
  // exited, so the run is concluded by the 1 s post-exit grace, not by 'close'.
  // The fake waits until perl has left the group (it writes its pid after setsid), so the exit-time group kill cannot reach it.
  const ESCAPEE = 'D="$(dirname "$0")"\nperl -MPOSIX -e \'POSIX::setsid(); open(F, ">$ARGV[0]"); print F $$; close F; exec "sleep", "302"\' "$D/escapee.pid" &\nwhile [ ! -s "$D/escapee.pid" ]; do sleep 0.05; done\necho "early output"'

  it('a run that completed (exit 0, full output) is not reported as a timeout when the timer fires inside the post-exit grace', async () => {
    // Grace 5 s (a seam), timeout 2 s: the CLI exits well before the timer (even a cold perl on a loaded machine), and the timer lands inside the grace.
    const f = fake(ESCAPEE)
    const r = await run(f, [], { timeout: 2000 }, createRecapExec({ exitGraceMs: 5000 })).done
    expect(r.err).toBeNull()
    expect(r.stdout).toBe('early output\n')
    expect(await dead(f.gc())).toBe(true)
  }, 30_000)

  it('an abort that arrives inside the post-exit grace still rejects with AbortError (the caller asked to stop before the run was concluded)', async () => {
    const f = fake(ESCAPEE)
    const ac = new AbortController()
    const { done } = run(f, [], { signal: ac.signal }, createRecapExec({ exitGraceMs: 5000 }))
    expect(await until(() => existsSync(join(f.dir, 'escapee.pid')))).toBe(true)
    await sleep(300) // the CLI has exited by now; the grace (5 s) is still running
    ac.abort()
    const r = await done
    expect(r.err).toMatchObject({ name: 'AbortError' })
  })

  it('an already aborted signal never starts the CLI', async () => {
    const f = fake('echo should-not-run')
    const ac = new AbortController()
    ac.abort()
    const r = await run(f, [], { signal: ac.signal }).done
    expect(r.err).toMatchObject({ name: 'AbortError' })
    expect(existsSync(join(f.dir, 'gc.pid'))).toBe(false)
  })

  it('runRecap with a wrapper exec targeting the fake rejects on timeout and leaves no grandchild', async () => {
    const f = fake('sleep 300')
    // The wrapper ignores the CLI name and runs only the fake (no spec injects nodeRecapExec itself).
    const exec = (_file: string, _args: string[], o: RecapExecOptions, cb: Parameters<typeof nodeRecapExec>[3]): unknown => nodeRecapExec(f.path, [], o, cb)
    const cwd = join(mkdtempSync(join(tmpdir(), 'tt-recap-exec-cwd-')), 'c')
    made.push(join(cwd, '..'))
    await expect(runRecap('claude', 'p', { exec, cwd, timeoutMs: 1500 })).rejects.toMatchObject({ killed: true })
    expect(await dead(f.gc())).toBe(true)
  })

  it('closing the recaps aborts a running fake run and kills its group', async () => {
    const f = fake('sleep 300')
    const exec = (_file: string, _args: string[], o: RecapExecOptions, cb: Parameters<typeof nodeRecapExec>[3]): unknown => nodeRecapExec(f.path, [], o, cb)
    const cwd = join(mkdtempSync(join(tmpdir(), 'tt-recap-exec-svc-')), 'c')
    made.push(join(cwd, '..'))
    const svc = createWorklogService(fixtureDeps({ recapCli: 'claude', recapExec: exec as never, recapCwd: cwd }), { background: false })
    const day = await svc.day('2026-09-30', [])
    expect(day.projects.some((p) => p.recap.status === 'pending')).toBe(true)
    expect(await gcReady(f)).toBe(true)
    const gc = f.gc()
    expect(alive(gc)).toBe(true)
    svc.close()
    expect(await dead(gc)).toBe(true)
  })

  it('the exit listener exists only while a group is live', async () => {
    // An earlier test's group may still be winding down: wait for the idle state, then it must be the baseline.
    expect(await until(() => process.listenerCount('exit') === IDLE_EXIT_LISTENERS)).toBe(true)
    const f = fake('sleep 300')
    const { done } = run(f, [], { timeout: 1500 })
    expect(process.listenerCount('exit')).toBe(IDLE_EXIT_LISTENERS + 1)
    await done
    expect(process.listenerCount('exit')).toBe(IDLE_EXIT_LISTENERS)
    // A finished run and a failed spawn leave nothing behind either.
    await run(fake('echo ok')).done
    await run(join(tmpdir(), 'tt-no-such-recap-cli')).done
    expect(process.listenerCount('exit')).toBe(IDLE_EXIT_LISTENERS)
    // An error exit and an abort release the hook too.
    await run(fake('exit 3')).done
    expect(process.listenerCount('exit')).toBe(IDLE_EXIT_LISTENERS)
    const ac = new AbortController()
    const aborted = fake('sleep 300')
    const { done: abortedDone } = run(aborted, [], { signal: ac.signal })
    expect(process.listenerCount('exit')).toBe(IDLE_EXIT_LISTENERS + 1)
    ac.abort()
    await abortedDone
    expect(process.listenerCount('exit')).toBe(IDLE_EXIT_LISTENERS)
  })
})

describe('killProcessGroup', () => {
  const child = (pid: number | undefined): { pid: number | undefined; kill: ReturnType<typeof vi.fn> } => ({ pid, kill: vi.fn(() => true) })

  it('never signals pid 0, 1, NaN, undefined, a negative or a fractional pid: it falls back to the child handle', () => {
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    for (const pid of [0, 1, Number.NaN, undefined, -5, 2.5, Number.POSITIVE_INFINITY]) {
      const c = child(pid)
      killProcessGroup(c, 'SIGKILL')
      expect(c.kill, String(pid)).toHaveBeenCalledWith('SIGKILL')
    }
    expect(spy).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('signals the negative pid (the group) and not the child handle for a valid pid', () => {
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const c = child(4242)
    killProcessGroup(c, 'SIGKILL')
    expect(spy).toHaveBeenCalledExactlyOnceWith(-4242, 'SIGKILL')
    expect(c.kill).not.toHaveBeenCalled()
  })

  it('a group that is already gone (ESRCH) is not an error, and any other failure falls back to the child handle', () => {
    const gone = Object.assign(new Error('no such process'), { code: 'ESRCH' })
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => { throw gone })
    const c = child(4242)
    expect(() => killProcessGroup(c, 'SIGKILL')).not.toThrow()
    expect(c.kill).not.toHaveBeenCalled()
    spy.mockImplementation(() => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }) })
    const d = child(4242)
    expect(() => killProcessGroup(d, 'SIGKILL')).not.toThrow()
    expect(d.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('on Windows there is no process group: only the child handle is signalled', () => {
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const c = child(4242)
      killProcessGroup(c, 'SIGKILL')
      expect(c.kill).toHaveBeenCalledWith('SIGKILL')
      expect(spy).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
  })
})
