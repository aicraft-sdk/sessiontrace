import { spawn } from 'node:child_process'
import type { RecapExec } from './recap-cli.js'

// Recap executor (Decision 9). The recap CLI (`claude -p`, `cursor-agent -p`) can start helpers of its own, and
// execFile only ever signals the direct child: a timeout or a shutdown left those helpers running. Here the CLI is
// spawned as the leader of its own process group (detached, macOS and Linux) and every kill goes to the whole group.
//
//  - The group is killed on timeout, abort, buffer overflow and when the direct child exits (that reaps helpers that
//    still hold the output pipes, so the run settles instead of waiting for them).
//  - A detached group no longer receives the terminal's SIGINT or SIGHUP, so two things end it with the server:
//    (1) `sessiontrace serve` handles SIGINT, SIGTERM and SIGHUP by closing the server, which aborts the queue and
//    kills the group synchronously (commands/serve.ts); (2) live groups are tracked and one process.once('exit')
//    hook kills them synchronously on a normal exit, process.exit(), an uncaught exception or an unhandled rejection.
//    The hook is registered when the first group goes live and removed when the last one ends: no listener exists at
//    module load. serve is the only caller of this executor; another long-lived host must handle SIGHUP itself,
//    because the default SIGHUP action terminates the process without running 'exit' handlers.
//  - NOT covered: a group whose host was SIGKILLed (no code can run) and a helper that calls setsid() itself (it
//    leaves the group). Both are documented limits; a SIGTERM/SIGINT/SIGHUP of a host WITHOUT these handlers also
//    leaves the group (the hook does not run on a signal death).
//  - Output a helper writes after the direct child exited is dropped (the run is concluded at the child's exit).
//  - Windows has no process groups: no group call is made there (child.kill only; helpers are not reaped).
//  - pid reuse: a signal is only sent to `-pid` while the direct child has not exited (the pid is certainly ours), plus
//    once synchronously inside its 'exit' handler to reap leftovers. At that moment the group id is still reserved by
//    any surviving member; with none left the call is ESRCH. The residual risk is an unrelated process that received
//    the same number within the same tick and became a group leader: not reachable in practice, accepted.

type Sig = NodeJS.Signals
interface Killable { pid?: number | undefined; kill(sig?: Sig): unknown }

const usable = (pid: number | undefined): pid is number => Number.isInteger(pid) && (pid as number) > 1

/** The group of a spawned child when the platform has one and the pid is a real one; never pid 0, 1, NaN or undefined (`kill(-1)` would hit every process we may signal). */
export function killProcessGroup(child: Killable, sig: Sig = 'SIGKILL'): void {
  const pid = child.pid
  if (process.platform !== 'win32' && usable(pid)) {
    try {
      process.kill(-pid, sig)
      return
    } catch (err) {
      // The group is already gone: nothing to kill. Any other failure (EPERM, ...) falls back to the direct child.
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return
    }
  }
  try {
    child.kill(sig)
  } catch {
    // Best effort: the child may already be gone, and the run is being ended either way.
  }
}

// ---- live groups and the exit hook ----------------------------------------
const live = new Set<number>()
let hooked = false

function killLiveGroups(): void {
  for (const pid of live) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // ESRCH (already gone) or anything else: the process is exiting, nothing more can be done.
    }
  }
}
function track(pid: number): void {
  live.add(pid)
  if (!hooked) {
    hooked = true
    process.once('exit', killLiveGroups)
  }
}
function untrack(pid: number): void {
  live.delete(pid)
  if (live.size === 0 && hooked) {
    hooked = false
    process.removeListener('exit', killLiveGroups)
  }
}

/** After the direct child is gone, a helper that escaped the group (setsid) may still hold the pipes: settle anyway after this. */
const EXIT_GRACE_MS = 1_000

type Failure = Error & { code?: string | number | null; signal?: string | null; killed?: boolean; stdout?: string; stderr?: string }

function failure(message: string, extra: Partial<Failure>): Failure {
  return Object.assign(new Error(message), extra)
}

/**
 * Same contract as the execFile-based executor it replaces (`RecapExec`): utf8 stdout and stderr as strings, the
 * options' timeout, maxBuffer and abort signal, an error for a non-zero exit, the callback exactly once. The child's
 * stdin is /dev/null (`claude -p` would otherwise wait for piped input). Returns `{ pid, kill }`; `kill` signals the group.
 */
export function createRecapExec(cfg: { exitGraceMs?: number } = {}): RecapExec {
  const graceMs = cfg.exitGraceMs ?? EXIT_GRACE_MS
  return (file, args, opts, cb) => {
    let finished = false
    let forced: Failure | null = null
    let exited = false
    let stdout = ''
    let stderr = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const sig: Sig = opts.killSignal

    const abortError = (): Failure => failure('The operation was aborted', { name: 'AbortError', code: 'ABORT_ERR' })
    if (opts.signal?.aborted) {
      queueMicrotask(() => cb(abortError(), '', ''))
      return { pid: undefined, kill: () => true }
    }

    // Throws synchronously for an invalid argument (a NUL byte), like execFile; runRecap turns that into a rejection.
    const child = spawn(file, args, { cwd: opts.cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: opts.windowsHide })
    const pid = child.pid
    if (process.platform !== 'win32' && usable(pid)) track(pid)

    /** Only while the direct child is alive: its pid is certainly still ours. */
    const kill = (s: Sig = sig): boolean => {
      if (!exited) killProcessGroup(child, s)
      return true
    }

    const onAbort = (): void => {
      forced ??= abortError()
      kill()
      // The CLI already exited and only the post-exit grace is pending: answer the abort now, not when the grace ends.
      if (exited) finish(forced)
    }
    const finish = (err: Error | null): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      opts.signal?.removeEventListener('abort', onAbort)
        child.stdout?.destroy()
      child.stderr?.destroy()
      cb(err === null ? null : Object.assign(err, { stdout, stderr }), stdout, stderr)
    }

    const collect = (which: 'stdout' | 'stderr') => (chunk: string): void => {
      const have = which === 'stdout' ? stdout : stderr
      const room = opts.maxBuffer - Buffer.byteLength(have)
      if (Buffer.byteLength(chunk) > room) {
        const kept = Buffer.from(chunk).subarray(0, Math.max(0, room)).toString('utf8')
        if (which === 'stdout') stdout += kept
        else stderr += kept
        // Output that arrives after the CLI exited (a helper still writing) is cut at the limit, never an error.
        if (!exited) {
          forced ??= failure(`${which} maxBuffer length exceeded`, { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
          kill()
        }
        return
      }
      if (which === 'stdout') stdout += chunk
      else stderr += chunk
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', collect('stdout'))
    child.stderr?.on('data', collect('stderr'))

    if (opts.timeout > 0) {
      timer = setTimeout(() => {
        if (exited) return
        forced ??= failure(`Command failed: ${file} (timed out after ${opts.timeout} ms)`, { killed: true, signal: sig, code: null })
        kill()
      }, opts.timeout)
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    /** The outcome once the CLI is done: a forced stop wins, then a non-zero exit, else success. */
    const conclude = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (forced) return finish(forced)
      if (code !== 0) {
        const detail = stderr.trim()
        return finish(failure(`Command failed: ${file}${detail ? `\n${detail}` : ''}`, { code, signal, killed: false }))
      }
      finish(null)
    }

    // A spawn failure (ENOENT, EACCES): no pid, nothing to kill, one error.
    child.once('error', (err) => finish(err))
    child.once('exit', (code, signal) => {
      // Reap helpers that outlived the CLI (they would hold the pipes open), then forget the group.
      if (process.platform !== 'win32' && usable(pid)) {
        killProcessGroup(child, 'SIGKILL')
        untrack(pid)
      }
      exited = true
      // The CLI finished by itself: a timeout that has not fired yet no longer applies (an abort still does, until the run is concluded).
      clearTimeout(timer)
      graceTimer = setTimeout(() => conclude(code, signal), graceMs)
    })
    child.once('close', conclude)

    return { pid, kill }
  }
}

export const nodeRecapExec: RecapExec = createRecapExec()
