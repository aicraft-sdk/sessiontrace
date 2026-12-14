import { execFile } from 'node:child_process'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ListeningPort = {
  port: number
  pid: number
  command: string
  cwd?: string  // optional: from pwdx/lsof -p on macOS
}

export type InspectResult = {
  listeningPorts: ListeningPort[]
  error?: string  // populated when lsof unavailable or platform unsupported
}

// ---------------------------------------------------------------------------
// lsof output parsing
// ---------------------------------------------------------------------------

/**
 * Parse stdout from `lsof -nP -iTCP -sTCP:LISTEN`.
 *
 * Each data line has the format:
 *   COMMAND  PID  USER  FD  TYPE  DEVICE  SIZE/OFF  NODE  NAME
 *
 * The NAME column ends with `:<port>` for TCP listeners (e.g. `*:3000` or
 * `127.0.0.1:4200`). Port numbers <= 1024 are filtered out as system noise.
 */
function parseLsofOutput(stdout: string): ListeningPort[] {
  const lines = stdout.split('\n')
  const result: ListeningPort[] = []

  for (const line of lines) {
    // Skip header line and blank lines.
    if (!line.trim() || line.startsWith('COMMAND')) continue

    const parts = line.trim().split(/\s+/)
    // Minimum columns: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
    if (parts.length < 9) continue

    const command = parts[0] ?? ''
    const pid = parseInt(parts[1] ?? '', 10)
    const name = parts[8] ?? ''  // NAME column (index 8)

    if (Number.isNaN(pid)) continue

    // Extract port number from the NAME column: take the part after the last ':'.
    const colonIdx = name.lastIndexOf(':')
    if (colonIdx === -1) continue

    // Strip trailing " (LISTEN)" if present (some lsof versions include it in name).
    const portStr = name.slice(colonIdx + 1).replace(/\s.*$/, '')
    const port = parseInt(portStr, 10)

    if (Number.isNaN(port)) continue

    // Filter system ports (<= 1024).
    if (port <= 1024) continue

    result.push({ port, pid, command })
  }

  return result
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Inspect listening TCP ports on the current machine using `lsof`.
 *
 * Degrades gracefully:
 * - Returns `{ listeningPorts: [], error: 'unsupported platform' }` on Windows.
 * - Returns `{ listeningPorts: [], error: 'lsof unavailable' }` when lsof is
 *   not installed or fails to execute.
 * - Returns `{ listeningPorts: [], error: <message> }` on any other error.
 * - Never throws.
 *
 * Read-only: does NOT kill processes.
 *
 * TODO: kill flow (opt-in, xref plan Borrow 3) — implement as a separate, reviewed step.
 */
export async function inspectPorts(): Promise<InspectResult> {
  // Unsupported on Windows: lsof is a POSIX tool.
  if (process.platform === 'win32') {
    return { listeningPorts: [], error: 'unsupported platform' }
  }

  return new Promise<InspectResult>((resolve) => {
    execFile(
      'lsof',
      ['-nP', '-iTCP', '-sTCP:LISTEN'],
      { timeout: 5000, killSignal: 'SIGTERM' },
      (err, stdout, stderr) => {
        if (err) {
          const errnoErr = err as NodeJS.ErrnoException & { killed?: boolean }
          const code = errnoErr.code
          const errMsg =
            code === 'ENOENT' ? 'lsof unavailable' :
            errnoErr.killed ? 'lsof timed out' :
            err.message
          resolve({ listeningPorts: [], error: errMsg })
          return
        }

        try {
          const listeningPorts = parseLsofOutput(stdout)
          const stderrTrimmed = stderr?.trim()
          const warning = stderrTrimmed
            ? `lsof partial output: ${stderrTrimmed.split('\n')[0]}`
            : undefined
          resolve({ listeningPorts, ...(warning ? { error: warning } : {}) })
        } catch (parseErr) {
          const msg = parseErr instanceof Error ? parseErr.message : 'parse error'
          resolve({ listeningPorts: [], error: msg })
        }
      }
    )
  })
}
