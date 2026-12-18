import type { Command } from 'commander'
import { resolve } from 'node:path'
import { exportCloudSession, importCloudSessions } from '../cloud-bundle.js'
import { EXPORT_DIR_NAME } from '../cloud-sessions.js'
import { getClaudeProjectsDir } from '../timeline/synthesize.js'

export function register(program: Command): void {
  program
    .command('export-cloud')
    .description('Run inside a Claude Code on the web session: write this session to ./sessiontrace-export/ so `sessiontrace import` can bring it home')
    .option('--session <id>', 'Session id (default: the newest transcript for the current folder)')
    .option('--out <dir>', 'Output folder', EXPORT_DIR_NAME)
    .option('--no-redact', 'Keep secret-looking values as they are')
    .action((opts: { session?: string; out: string; redact: boolean }) => {
      try {
        const r = exportCloudSession({ projectsDir: getClaudeProjectsDir(), outDir: resolve(opts.out), cwd: process.cwd(), session: opts.session, redact: opts.redact })
        console.log(`Exported session ${r.sessionId} (${r.lines} lines) to ${r.file}`)
        console.log(opts.redact ? `Redacted ${r.redacted} secret-looking value${r.redacted === 1 ? '' : 's'}. Review the file before sharing it.` : 'Redaction was off. Review the file before sharing it.')
        console.log('Do not commit this folder to a shared branch you do not control. On your machine: sessiontrace import <folder or file>')
      } catch (err) {
        console.error(`export-cloud: ${(err as Error).message}`)
        process.exitCode = 1
      }
    })

  program
    .command('import <path...>')
    .description('Add sessions exported from a cloud agent (claude-web__*.jsonl files or a folder of them); they show a cloud badge')
    .action((paths: string[]) => {
      const results = importCloudSessions(paths, getClaudeProjectsDir())
      for (const r of results) console.log(`${r.status === 'imported' ? 'imported ' : r.status === 'unchanged' ? 'unchanged' : 'skipped  '} ${r.sessionId ?? r.file}${r.reason ? ` (${r.reason})` : ''}`)
      if (results.some((r) => r.status === 'skipped')) process.exitCode = 1
    })
}
