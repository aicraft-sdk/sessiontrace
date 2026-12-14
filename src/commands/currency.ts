import type { Command } from 'commander'
import { loadCurrency, getCurrency, isValidCurrencyCode } from '../currency.js'
import { readConfig, saveConfig, getConfigFilePath } from '../config.js'

export function register(program: Command): void {
  program
    .command('currency [code]')
    .description('Set display currency (e.g. tokentracker currency GBP)')
    .option('--symbol <symbol>', 'Override the currency symbol')
    .option('--reset', 'Reset to USD (removes currency config)')
    .action(async (code?: string, opts?: { symbol?: string; reset?: boolean }) => {
      if (opts?.reset) {
        const config = await readConfig()
        delete config.currency
        await saveConfig(config)
        console.log('\n  Currency reset to USD.\n')
        return
      }

      if (!code) {
        const { code: activeCode, rate, symbol } = getCurrency()
        if (activeCode === 'USD' && rate === 1) {
          console.log('\n  Currency: USD (default)')
          console.log(`  Config: ${getConfigFilePath()}\n`)
        } else {
          console.log(`\n  Currency: ${activeCode}`)
          console.log(`  Symbol: ${symbol}`)
          console.log(`  Rate: 1 USD = ${rate} ${activeCode}`)
          console.log(`  Config: ${getConfigFilePath()}\n`)
        }
        return
      }

      const upperCode = code.toUpperCase()
      if (!isValidCurrencyCode(upperCode)) {
        console.error(`\n  "${code}" is not a valid ISO 4217 currency code.\n`)
        process.exitCode = 1
        return
      }

      const config = await readConfig()
      config.currency = {
        code: upperCode,
        ...(opts?.symbol ? { symbol: opts.symbol } : {}),
      }
      await saveConfig(config)

      await loadCurrency()
      const { rate, symbol } = getCurrency()

      console.log(`\n  Currency set to ${upperCode}.`)
      console.log(`  Symbol: ${symbol}`)
      console.log(`  Rate: 1 USD = ${rate} ${upperCode}`)
      console.log(`  Config saved to ${getConfigFilePath()}\n`)
    })
}
