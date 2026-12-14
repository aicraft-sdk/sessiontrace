import type { Command } from 'commander'
import { readConfig, saveConfig, getConfigFilePath } from '../config.js'

export function register(program: Command): void {
  program
    .command('model-alias [from] [to]')
    .description('Map a provider model name to a canonical one for pricing (e.g. tokentracker model-alias my-model claude-opus-4-6)')
    .option('--remove <from>', 'Remove an alias')
    .option('--list', 'List configured aliases')
    .action(async (from?: string, to?: string, opts?: { remove?: string; list?: boolean }) => {
      const config = await readConfig()
      const aliases = config.modelAliases ?? {}

      if (opts?.list || (!from && !opts?.remove)) {
        const entries = Object.entries(aliases)
        if (entries.length === 0) {
          console.log('\n  No model aliases configured.')
          console.log(`  Config: ${getConfigFilePath()}\n`)
        } else {
          console.log('\n  Model aliases:')
          for (const [src, dst] of entries) {
            console.log(`    ${src} -> ${dst}`)
          }
          console.log(`  Config: ${getConfigFilePath()}\n`)
        }
        return
      }

      if (opts?.remove) {
        if (!(opts.remove in aliases)) {
          console.error(`\n  Alias not found: ${opts.remove}\n`)
          process.exitCode = 1
          return
        }
        delete aliases[opts.remove]
        config.modelAliases = Object.keys(aliases).length > 0 ? aliases : undefined
        await saveConfig(config)
        console.log(`\n  Removed alias: ${opts.remove}\n`)
        return
      }

      if (!from || !to) {
        console.error('\n  Usage: tokentracker model-alias <from> <to>\n')
        process.exitCode = 1
        return
      }

      aliases[from] = to
      config.modelAliases = aliases
      await saveConfig(config)
      console.log(`\n  Alias saved: ${from} -> ${to}`)
      console.log(`  Config: ${getConfigFilePath()}\n`)
    })
}
