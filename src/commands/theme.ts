import type { Command } from 'commander'
import { readConfig, saveConfig, getConfigFilePath } from '../config.js'
import { THEMES } from '../dashboard/theme.js'
import type { ThemeName } from '../dashboard/theme.js'

export function register(program: Command): void {
  program
    .command('theme [name]')
    .description('View or set the display theme (e.g. sessiontrace theme default)')
    .option('--list', 'List available themes')
    .action(async (name?: string, opts?: { list?: boolean }) => {
      if (opts?.list) {
        console.log('\n  Available themes:')
        for (const t of THEMES) {
          console.log(`    ${t}`)
        }
        console.log()
        return
      }

      if (name !== undefined) {
        if (!(THEMES as readonly string[]).includes(name)) {
          console.error(`\n  Unknown theme: ${name}`)
          console.error(`  Available themes: ${THEMES.join(', ')}\n`)
          process.exitCode = 1
          return
        }
        const config = await readConfig()
        config.theme = name as ThemeName
        await saveConfig(config)
        console.log(`\n  Theme set to: ${name}`)
        console.log(`  Config: ${getConfigFilePath()}\n`)
        return
      }

      // No arg: show current theme
      const config = await readConfig()
      const current = config.theme ?? 'default'
      console.log(`\n  Current theme: ${current}`)
      console.log(`  Config: ${getConfigFilePath()}\n`)
    })
}
