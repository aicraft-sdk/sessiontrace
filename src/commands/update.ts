// `sessiontrace update`: checks the npm registry for a newer version and installs it when this copy is a global
// npm install the user can write to; otherwise prints the command to run. `--check` only reports.
// An explicit command, so it checks even when the automatic check (Settings tab) is off.
import type { Command } from 'commander'
import { getUpdateState } from '../update/check.js'
import { detectInstall, installVersion } from '../update/install.js'

export function register(program: Command): void {
  program
    .command('update')
    .description('Check for a newer sessiontrace and install it (global npm installs), or print the command to run')
    .option('--check', 'Only check and report; install nothing')
    .action(async (opts: { check?: boolean }) => {
      const state = await getUpdateState('always')
      if (state.error) {
        console.error(`sessiontrace ${state.current}: ${state.error}`)
        process.exitCode = 1
        return
      }
      if (!state.available || state.latest === null) {
        console.log(`sessiontrace ${state.current} is the latest version.`)
        return
      }
      console.log(`sessiontrace ${state.latest} is available (you have ${state.current}).`)
      const install = await detectInstall(false)
      if (opts.check || !install.canUpdate) {
        if (!opts.check) console.log(install.note)
        if (install.command) console.log(`  ${install.command}`)
        return
      }
      console.log(`Running npm install -g sessiontrace@${state.latest} …`)
      const result = await installVersion(state.latest)
      if (result.output) console.log(result.output)
      if (!result.ok) {
        console.error(`sessiontrace: the update failed. Run it yourself: ${install.command ?? 'npm install -g sessiontrace@latest'}`)
        process.exitCode = 1
        return
      }
      console.log(`Updated to ${state.latest}. Restart \`sessiontrace serve\` if it is running.`)
    })
}
