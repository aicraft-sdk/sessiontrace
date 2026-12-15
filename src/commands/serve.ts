import type { Command } from 'commander'
import type { Server } from 'node:http'
import { listen } from '../timeline/server.js'
import { exitWhenWorkersAllow } from './serve-exit.js'

type ShutdownSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'
export interface ShutdownOptions {
  /** Test seam: where signals come from (default: the process). */
  proc?: { on(signal: ShutdownSignal, fn: () => void): unknown; off(signal: ShutdownSignal, fn: () => void): unknown }
  /** Test seam (default: process.exit). */
  exit?: (code: number) => void
  /** How long shutdown waits for Cursor worker threads to exit before the process is killed instead (default 800 ms). */
  workerGraceMs?: number
  /** How long a server that will not close is waited on before giving up with exit 1. */
  graceMs?: number
  /** Test seam: where the shutdown failure line goes (default: stderr). */
  log?: (message: string) => void
}

/**
 * Ctrl+C / SIGTERM / SIGHUP close the server instead of killing the process, so its `close` hook (the work log
 * service's last index save) runs. Exits 0 once closed, 1 if the server will not close within `graceMs`
 * or reports a close error. Shutdown runs once however many signals arrive (repeated Ctrl+C is swallowed; SIGINT then SIGTERM is
 * one shutdown); the grace period is measured from the first signal and a close that finishes first wins.
 */
export function installShutdownHandlers(server: Server, opts: ShutdownOptions = {}): () => void {
  const proc = opts.proc ?? process
  const exit = opts.exit ?? ((code: number) => { void exitWhenWorkersAllow(code, { graceMs: opts.workerGraceMs }) })
  const graceMs = opts.graceMs ?? 3000
  // SIGHUP (the terminal closing) joins the list: a recap CLI runs in its own process group, which no longer gets the
  // terminal's hangup, so the close path (queue abort -> synchronous group kill) is what ends it. Exit code 0, like SIGINT.
  const signals: ShutdownSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const log = opts.log ?? ((m: string) => console.error(m))
  let shuttingDown = false
  let finished = false
  const handler = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    const giveUp = setTimeout(() => {
      if (finished) return
      finished = true
      log(`serve: the server did not close within ${graceMs} ms; exiting without waiting for it`)
      exit(1)
    }, graceMs)
    giveUp.unref?.()
    server.close((err?: Error) => {
      if (finished) return
      finished = true
      clearTimeout(giveUp)
      // ERR_SERVER_NOT_RUNNING: it was already closed, which is what we wanted.
      const failed = err !== undefined && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
      if (failed) log(`serve: could not close the server cleanly: ${err.message}`)
      // The work log close hook runs in a microtask after the close event: exit only after it.
      setImmediate(() => exit(failed ? 1 : 0))
    })
    // Keep-alive and streaming connections would otherwise hold close() open.
    server.closeAllConnections?.()
  }
  // `on`, not `once`: the handler is idempotent, and a once-listener would be gone for a second Ctrl+C, which then kills the process before the final save.
  for (const s of signals) proc.on(s, handler)
  return () => { for (const s of signals) proc.off(s, handler) }
}

/**
 * `serve --exit-with-stdin`: the desktop app keeps the engine's stdin open as a pipe, so when the app
 * goes away (quit, crash, force quit) the pipe closes and the server shuts down the normal way,
 * instead of lingering on its port. Returns a function that stops watching.
 */
export function shutdownWhenStdinCloses(
  stdin: Pick<NodeJS.ReadStream, 'on' | 'off' | 'resume'> = process.stdin,
  trigger: () => void = () => { process.emit('SIGTERM') },
): () => void {
  let fired = false
  const onEnd = (): void => {
    if (fired) return
    fired = true
    trigger()
  }
  stdin.on('end', onEnd)
  stdin.on('close', onEnd)
  stdin.on('error', onEnd)
  stdin.resume() // 'end' only fires once the stream is flowing; nothing is ever read from it
  return () => {
    stdin.off('end', onEnd)
    stdin.off('close', onEnd)
    stdin.off('error', onEnd)
  }
}

export function register(program: Command): void {
  program
    .command('serve')
    .description('Start an HTTP server on http://127.0.0.1:<port> that renders the Token Tracker, the context timeline (live + synthesized) and the Work Log (loopback only).')
    .option('--port <n>', 'Port to listen on (default 7878)', (v: string) => {
      if (!/^\d+$/.test(v)) {
        console.error(`serve: --port must be a positive integer; got "${v}"`)
        process.exit(1)
      }
      return parseInt(v, 10)
    }, 7878)
    .option('--host <addr>', 'Host to bind to (default 127.0.0.1)', '127.0.0.1')
    .option('--strict-host', 'Only answer requests whose Host header is a loopback name (127.0.0.1, localhost, [::1]); blocks DNS-rebinding pages. Do not use behind a port forward that rewrites Host')
    .option('--exit-with-stdin', 'Shut down when stdin closes (used by the desktop app so the server never outlives it)')
    .option('--app', 'Dashboard wording for the desktop app: setup hints point to the app\'s Settings instead of CLI commands')
    .action(async (opts: { port: number; host: string; strictHost?: boolean; exitWithStdin?: boolean; app?: boolean }) => {
      try {
        // An empty HOME would make every data path relative to the working directory: refuse before listening.
        // The CLI gate (cli-gate.ts) refuses first with the same wording; this stays for programmatic register() use.
        const { homeProblem } = await import('../worklog/deps.js')
        const problem = homeProblem()
        if (problem) {
          console.error(`serve: ${problem}`)
          process.exit(1)
        }
        const { port, server } = await listen(opts.port, opts.host, { strictHost: opts.strictHost === true, app: opts.app === true })
        installShutdownHandlers(server)
        if (opts.exitWithStdin) shutdownWhenStdinCloses()
        console.log(`tokentracker timeline → http://${opts.host}:${port}`)
        console.log('press Ctrl+C to stop')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EADDRINUSE') {
          console.error(`serve: port ${opts.port} is in use; pass --port=<n> to pick another`)
        } else {
          console.error(`serve: ${(err as Error).message}`)
        }
        process.exit(1)
      }
    })
}
