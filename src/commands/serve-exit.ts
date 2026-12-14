import { waitForCursorWorkers } from '../providers/cursor-worker-runner.js'

/** How long shutdown waits for Cursor worker threads to exit before it stops waiting for them. */
export const DEFAULT_WORKER_EXIT_GRACE_MS = 800

export interface ExitDeps {
  graceMs?: number
  wait?: (ms: number) => Promise<boolean>
  exit?: (code: number) => void
  kill?: () => void
}

/**
 * Leaves the process. Worker threads read the Cursor database in short, bounded steps (a byte-budgeted batch takes
 * milliseconds), so they normally exit well inside the grace and the exit status is `code`. A thread inside a native
 * sqlite call that exceeds the grace cannot be interrupted and process.exit() would wait for it (measured: tens of
 * seconds), so then, and only then, the process is killed (exit status 137; the work log was already saved by the
 * server's close hook).
 */
export async function exitWhenWorkersAllow(code: number, deps: ExitDeps = {}): Promise<void> {
  const wait = deps.wait ?? waitForCursorWorkers
  const exit = deps.exit ?? ((c: number) => process.exit(c))
  const kill = deps.kill ?? (() => { process.kill(process.pid, 'SIGKILL') })
  const clean = await wait(deps.graceMs ?? DEFAULT_WORKER_EXIT_GRACE_MS)
  if (clean) exit(code)
  else kill()
}
