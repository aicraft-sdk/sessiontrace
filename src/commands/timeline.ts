/**
 * `tokentracker timeline` subcommand group — Phase 12.
 * Currently exposes only one sub-sub-command:
 *   tokentracker timeline diff <sessionA> <sessionB>
 *
 * Prints the browser URL to open for the diff view.
 * The browser-side split-canvas rendering is handled by the HTTP server.
 */
import { type Command } from 'commander'

export function register(program: Command): void {
  const timeline = program
    .command('timeline')
    .description('Timeline canvas tools')

  timeline
    .command('diff <sessionA> <sessionB>')
    .description('Show a side-by-side diff of two sessions in the browser canvas')
    .action((sessionA: string, sessionB: string) => {
      const url = `http://127.0.0.1:8080/?diff=${encodeURIComponent(sessionA)},${encodeURIComponent(sessionB)}`
      process.stdout.write(
        'Open the diff view in your browser:\n' +
        '  1. Run: tokentracker serve\n' +
        '  2. Open: ' + url + '\n'
      )
    })
}
