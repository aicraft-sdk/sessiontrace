import type { Command } from 'commander'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { startProxyServer, type ProxyServerHandle, type ProxyServerOptions } from '../proxy/server.js'
import { analyzeCapturedRequest, renderMarkdownTable, deriveCalibration } from '../proxy/analyze.js'
import { writeCalibrationFile } from '../proxy/calibration.js'
import { getCacheDir } from '../token-constants.js'

const REPORT_FILENAME = 'proxy-report.md'

export interface RunProxyCommandOptions {
  port?: number
  upstream?: string
  timeoutMs?: number
}

export interface RunProxyCommandDeps {
  start?: (opts: ProxyServerOptions) => Promise<ProxyServerHandle>
  writeCalibration?: typeof writeCalibrationFile
  onReady?: (port: number) => void
  /** Resolves when the operator wants to stop capturing. Defaults to waiting for SIGINT. */
  waitForStop?: () => Promise<void>
}

export interface RunProxyCommandResult {
  reportPath: string
  capturedCount: number
}

function defaultWaitForStop(): Promise<void> {
  return new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve())
  })
}

/**
 * Run the proxy, capture requests until the operator stops it, then write a
 * ranked markdown report + calibration overrides to the gitignored cache dir.
 * Uses the most recent capture as the representative request for sizing —
 * tool/system segments are effectively identical across turns in a session,
 * so a single representative capture is sufficient without needing to
 * average across many.
 */
export async function runProxyCommand(
  opts: RunProxyCommandOptions = {},
  deps: RunProxyCommandDeps = {},
): Promise<RunProxyCommandResult | null> {
  const start = deps.start ?? startProxyServer
  const writeCalibration = deps.writeCalibration ?? writeCalibrationFile
  const waitForStop = deps.waitForStop ?? defaultWaitForStop

  const handle = await start({
    port: opts.port,
    upstreamBaseUrl: opts.upstream,
    timeoutMs: opts.timeoutMs,
  })

  deps.onReady?.(handle.port)
  process.stdout.write(`sessiontrace proxy: listening on http://127.0.0.1:${handle.port} — press Ctrl+C to stop and write the report\n`)

  await waitForStop()
  await handle.close()

  const captures = handle.getCapturedRequests()
  if (captures.length === 0) {
    process.stderr.write('sessiontrace proxy: no requests captured — nothing to report\n')
    return null
  }

  const latest = captures[captures.length - 1]!

  let breakdown: ReturnType<typeof analyzeCapturedRequest>
  let table: string
  let calibration: ReturnType<typeof deriveCalibration>
  try {
    // Captured request bodies are `JSON.parse`'d off the wire with no
    // runtime shape validation (see server.ts). analyze.ts already guards
    // the shapes it anticipates, but this try/catch is defense-in-depth
    // against shapes it doesn't — a throw here must never discard the whole
    // capture session behind an opaque top-level error; the operator still
    // gets to know how many requests were captured.
    breakdown = analyzeCapturedRequest(latest)
    table = renderMarkdownTable(breakdown)
    calibration = deriveCalibration(breakdown)
  } catch (err) {
    process.stderr.write(
      `sessiontrace proxy: captured ${captures.length} request(s) but failed to analyze the latest one (${(err as Error).message}) — nothing written\n`,
    )
    return null
  }

  // Resolved inside the try below: with an empty HOME and no override it throws, and that must end in the
  // "failed to write" line (the table is already printed), not an unhandled rejection.
  let cacheDir: string | undefined
  let reportPath = REPORT_FILENAME

  // Print the already-computed table BEFORE attempting persistence. A write
  // failure (disk full, EACCES, ...) below must never cost the operator the
  // entire computed report — it already exists fully in memory by this
  // point. Safe to print: the table is names + counts only, never raw
  // captured prompt/tool-argument content (secrets discipline — see server.ts).
  process.stdout.write(`\n${table}\n\ncaptured ${captures.length} request(s)\n`)

  try {
    cacheDir = getCacheDir()
    reportPath = join(cacheDir, REPORT_FILENAME)
    await mkdir(cacheDir, { recursive: true })
    await writeFile(reportPath, table, 'utf-8')
    await writeCalibration(calibration, cacheDir)
  } catch (err) {
    // Don't rethrow: the specific, actionable message (with cache-dir
    // context) is already printed here — matching the analysis-failure path
    // above, which also returns null instead of throwing. Rethrowing would
    // make register()'s own catch print a second, less specific message for
    // the exact same failure.
    process.stderr.write(`sessiontrace proxy: failed to write report/calibration${cacheDir === undefined ? '' : ` to ${cacheDir}`}: ${(err as Error).message}\n`)
    return null
  }

  process.stdout.write(`sessiontrace proxy: report written to ${reportPath} (gitignored cache, not the repo)\n`)

  return { reportPath, capturedCount: captures.length }
}

export function register(program: Command): void {
  program
    .command('proxy')
    .description(
      'Run a local logging proxy in front of the real Anthropic API to capture real per-tool/segment token sizes, print a ranked markdown table, and write calibration constants to the gitignored cache.',
    )
    .option('--port <n>', 'Port to listen on (default 7979)', (v: string) => parseInt(v, 10))
    .option('--upstream <url>', 'Upstream API base URL (default https://api.anthropic.com)')
    .option('--timeout-ms <n>', 'Upstream request timeout in ms (default 30000)', (v: string) => parseInt(v, 10))
    .action(async (options: { port?: number; upstream?: string; timeoutMs?: number }) => {
      try {
        const result = await runProxyCommand(options)
        if (result === null) process.exitCode = 1
      } catch (err) {
        process.stderr.write(`sessiontrace proxy: ${(err as Error).message}\n`)
        process.exitCode = 1
      }
    })
}
