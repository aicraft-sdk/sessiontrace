import { accessSync, constants } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { nodeRecapExec } from './recap-exec.js'
import { readEnv } from '../env-names.js'

// Recap CLI runner (Decision 15): picks `claude` or `cursor-agent` and runs one
// prompt through it (argv, no shell; recap-exec.ts spawns it in its own process group). Pure of env and config: the
// environment and the executor are parameters, deps.ts is the only place that
// supplies process.env. A new module on purpose: ai/summary.ts runs a different
// binary and is not touched.

export type RecapCli = 'claude' | 'cursor-agent'
export type RecapPref = 'auto' | RecapCli | 'off'

export interface RecapExecOptions {
  cwd: string
  timeout: number
  maxBuffer: number
  encoding: 'utf8'
  windowsHide: true
  /** A child that ignores SIGTERM must still die: the executor kills the group with this on timeout and on abort. */
  killSignal: 'SIGKILL'
  signal?: AbortSignal
}
/** The executor the runner uses (execFile-shaped); specs inject a stub, deps.ts supplies nodeRecapExec. */
export type RecapExec = (file: string, args: string[], opts: RecapExecOptions, cb: (err: Error | null, stdout: string, stderr: string) => void) => unknown

export const RECAP_TIMEOUT_MS = 60_000
/** The watchdog fires this long after execFile's own timeout, for a callback that never comes (grandchild holding stdout). */
export const RECAP_WATCHDOG_GRACE_MS = 2_000
export const RECAP_MAX_BUFFER = 65536
export const DEFAULT_RECAP_MODEL = 'haiku'

// The real executor (process group, group kill, exit hook) lives in recap-exec.ts; re-exported so deps.ts and the specs keep this path.
export { nodeRecapExec }

/** True when `bin` is an executable file in a PATH entry of `env` (a stat walk; nothing is spawned). */
export function defaultWhich(bin: string, env: Readonly<Record<string, string | undefined>>): boolean {
  const path = env['PATH']
  if (!path) return false
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    try {
      accessSync(join(dir, bin), constants.X_OK)
      return true
    } catch {
      // Whatever the code (ENOENT, EACCES, ERR_INVALID_ARG_VALUE for a NUL byte, ...), this entry does not hold it.
    }
  }
  return false
}

const PREFS: readonly string[] = ['auto', 'claude', 'cursor-agent', 'off']
const isPref = (v: string | undefined): v is RecapPref => v !== undefined && PREFS.includes(v)

/**
 * Env `TOKENTRACKER_RECAP_CLI` beats the config value; an unknown env value is ignored. `auto` (the default) tries
 * claude, then cursor-agent. An explicit choice is honoured alone: it never falls back to the other CLI.
 */
export function detectRecapCli(
  pref: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  which: (bin: string, env: Readonly<Record<string, string | undefined>>) => boolean = defaultWhich,
): RecapCli | null {
  const fromEnv = readEnv('RECAP_CLI', env)?.trim().toLowerCase()
  const chosen: RecapPref = isPref(fromEnv) ? fromEnv : isPref(pref) ? pref : 'auto'
  if (chosen === 'off') return null
  const candidates: RecapCli[] = chosen === 'auto' ? ['claude', 'cursor-agent'] : [chosen]
  return candidates.find((c) => which(c, env)) ?? null
}

export function recapArgv(cli: RecapCli, prompt: string, opts: { model?: string; cwd: string }): string[] {
  if (cli === 'claude') return ['-p', '--no-session-persistence', '--strict-mcp-config', '--model', opts.model ?? DEFAULT_RECAP_MODEL, prompt]
  return ['-p', '--output-format', 'text', '--trust', '--workspace', opts.cwd, prompt]
}

export interface RunRecapOptions {
  exec?: RecapExec
  /** The neutral working directory (created here); its sessions are excluded from every payload. */
  cwd: string
  model?: string
  timeoutMs?: number
  /** Extra time after `timeoutMs` before the watchdog kills the child and rejects on its own. */
  watchdogGraceMs?: number
  signal?: AbortSignal
}

/** One recap run: the trimmed stdout. Rejects on a CLI error, a timeout or empty output. */
export async function runRecap(cli: RecapCli, prompt: string, opts: RunRecapOptions): Promise<string> {
  // The prompt is the last argv entry: one that starts with a dash would be parsed as a flag.
  if (prompt.startsWith('-')) throw new Error('recap prompt must not start with a dash (it would parse as a flag)')
  await mkdir(opts.cwd, { recursive: true, mode: 0o700 })
  if (opts.signal?.aborted) throw new Error('recap run aborted')
  const exec = opts.exec ?? nodeRecapExec
  const timeoutMs = opts.timeoutMs ?? RECAP_TIMEOUT_MS
  const stdout = await new Promise<string>((resolve, reject) => {
    let child: unknown
    let timer: ReturnType<typeof setTimeout> | undefined
    const kill = (): void => {
      try {
        ;(child as { kill?: (sig: string) => unknown } | null | undefined)?.kill?.('SIGKILL')
      } catch {
        // Killing is best effort (the child may already be gone); the run is being rejected either way.
      }
    }
    // The promise must settle even when execFile's callback never fires: the queue runs one job at a time.
    const settle = (fn: () => void): void => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      kill()
      settle(() => reject(new Error('recap run aborted')))
    }
    timer = setTimeout(() => {
      kill()
      settle(() => reject(new Error('recap CLI timed out (watchdog)')))
    }, timeoutMs + (opts.watchdogGraceMs ?? RECAP_WATCHDOG_GRACE_MS))
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      child = exec(cli, recapArgv(cli, prompt, { cwd: opts.cwd, ...(opts.model !== undefined ? { model: opts.model } : {}) }), {
        cwd: opts.cwd,
        timeout: timeoutMs,
        maxBuffer: RECAP_MAX_BUFFER,
        encoding: 'utf8',
        windowsHide: true,
        killSignal: 'SIGKILL',
        ...(opts.signal ? { signal: opts.signal } : {}),
      }, (err, out) => settle(() => (err ? reject(err) : resolve(out))))
    } catch (err) {
      settle(() => reject(err))
    }
  })
  const text = stdout.trim()
  if (text.length === 0) throw new Error('recap CLI returned empty output')
  return text
}
