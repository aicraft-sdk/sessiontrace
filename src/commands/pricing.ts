// `sessiontrace pricing`: which model price list is in use, and the opt-in download of a newer one.
//   sessiontrace pricing                 where prices come from (bundled with this release, or downloaded) and as of when
//   sessiontrace pricing refresh         download LiteLLM's list once now (works whatever the auto setting is)
//   sessiontrace pricing auto on|off     download it at most once a day (`pricing.refresh` in config.json; off by default)
// Each release bundles the list as of its build, so nothing here is needed for costs to work offline.
import type { Command } from 'commander'
import { getPricingInfo, loadPricing, refreshPricingNow, setPricingRefresh, type PricingInfo } from '../models.js'

function describe(info: PricingInfo): string {
  const day = info.asOf.slice(0, 10)
  const where = info.source === 'bundled' ? `bundled with this release (prices as of ${day})` : `downloaded from LiteLLM on ${day}`
  const auto = info.refresh.enabled
    ? 'Daily download: on' + (info.refresh.setBy === 'env' ? ' (SESSIONTRACE_PRICING_REFRESH)' : '')
    : 'Daily download: off' + (info.refresh.setBy === 'env' ? ' (SESSIONTRACE_PRICING_REFRESH)' : ' (turn on: sessiontrace pricing auto on)')
  return `Model prices: ${info.models} models, ${where}.\n${auto}`
}

export function register(program: Command): void {
  const cmd = program
    .command('pricing')
    .description('Show where model prices come from; download a newer list (opt-in)')
    .action(async () => {
      await loadPricing()
      console.log(describe(await getPricingInfo()))
    })
  cmd
    .command('refresh')
    .description("Download LiteLLM's model price list now")
    .action(async () => {
      try {
        console.log(describe(await refreshPricingNow()))
      } catch (err) {
        console.error(`sessiontrace: could not download the price list (${err instanceof Error ? err.message : String(err)}); the bundled prices stay in use`)
        process.exitCode = 1
      }
    })
  cmd
    .command('auto <state>')
    .description('Turn the daily price download on or off')
    .action(async (state: string) => {
      const s = state.toLowerCase()
      if (s !== 'on' && s !== 'off') {
        console.error('sessiontrace: use `sessiontrace pricing auto on` or `sessiontrace pricing auto off`')
        process.exitCode = 1
        return
      }
      await setPricingRefresh(s === 'on')
      console.log(describe(await getPricingInfo()))
    })
}
