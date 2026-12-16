import type { Command } from 'commander'
import { inspectPorts } from '../process-inspect.js'

export function register(program: Command): void {
  program
    .command('ports')
    .description('Show agent-spawned listening ports detected via lsof')
    .option('--json', 'Output raw JSON instead of formatted table')
    .action(async (opts: { json?: boolean }) => {
      const result = await inspectPorts()

      // Warn on stderr if lsof was unavailable or errored — but do NOT fail hard.
      if (result.error) {
        process.stderr.write(`sessiontrace ports: warning — ${result.error}\n`)
      }

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              listeningPorts: result.listeningPorts,
              ...(result.error ? { error: result.error } : {}),
              generatedAt: new Date().toISOString(),
            },
            null,
            2
          )
        )
        return
      }

      // Formatted table output.
      if (result.listeningPorts.length === 0) {
        console.log('No agent-related listening ports found.')
        return
      }

      const header = 'PORT   PID     COMMAND'
      const sep = '─'.repeat(header.length)
      console.log(header)
      console.log(sep)
      for (const entry of result.listeningPorts) {
        const port = String(entry.port).padEnd(6)
        const pid = String(entry.pid).padEnd(7)
        const cmd = entry.command
        console.log(`${port} ${pid} ${cmd}`)
      }
    })
}
