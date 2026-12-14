import type { Command } from 'commander'
import { clearPlan, readPlan, savePlan, getConfigFilePath } from '../config.js'
import { clampResetDay } from '../plan-usage.js'
import { getPresetPlan, isPlanId, isPlanProvider, planDisplayName } from '../plans.js'
import { parseInteger, parseNumber } from './_shared.js'

export function register(program: Command): void {
  program
    .command('plan [action] [id]')
    .description('Show or configure a subscription plan for overage tracking')
    .option('--format <format>', 'Output format: text or json', 'text')
    .option('--monthly-usd <n>', 'Monthly plan price in USD (for custom)', parseNumber)
    .option('--provider <name>', 'Provider scope: all, claude, codex, cursor', 'all')
    .option('--reset-day <n>', 'Day of month plan resets (1-28)', parseInteger, 1)
    .action(async (action?: string, id?: string, opts?: { format?: string; monthlyUsd?: number; provider?: string; resetDay?: number }) => {
      const mode = action ?? 'show'

      if (mode === 'show') {
        const plan = await readPlan()
        const displayPlan = !plan || plan.id === 'none'
          ? { id: 'none', monthlyUsd: 0, provider: 'all', resetDay: 1, setAt: null }
          : {
              id: plan.id,
              monthlyUsd: plan.monthlyUsd,
              provider: plan.provider,
              resetDay: clampResetDay(plan.resetDay),
              setAt: plan.setAt,
            }
        if (opts?.format === 'json') {
          console.log(JSON.stringify(displayPlan))
          return
        }
        if (!plan || plan.id === 'none') {
          console.log('\n  Plan: none')
          console.log('  API-pricing view is active.')
          console.log(`  Config: ${getConfigFilePath()}\n`)
          return
        }
        console.log(`\n  Plan: ${planDisplayName(plan.id)} (${plan.id})`)
        console.log(`  Budget: $${plan.monthlyUsd}/month`)
        console.log(`  Provider: ${plan.provider}`)
        console.log(`  Reset day: ${clampResetDay(plan.resetDay)}`)
        console.log(`  Set at: ${plan.setAt}`)
        console.log(`  Config: ${getConfigFilePath()}\n`)
        return
      }

      if (mode === 'reset') {
        await clearPlan()
        console.log('\n  Plan reset. API-pricing view is active.\n')
        return
      }

      if (mode !== 'set') {
        console.error('\n  Usage: tokentracker plan [set <id> | reset]\n')
        process.exitCode = 1
        return
      }

      if (!id || !isPlanId(id)) {
        console.error(`\n  Plan id must be one of: claude-pro, claude-max, cursor-pro, custom, none; got "${id ?? ''}".\n`)
        process.exitCode = 1
        return
      }

      const resetDay = opts?.resetDay ?? 1
      if (!Number.isInteger(resetDay) || resetDay < 1 || resetDay > 28) {
        console.error(`\n  --reset-day must be an integer from 1 to 28; got ${resetDay}.\n`)
        process.exitCode = 1
        return
      }

      if (id === 'none') {
        await clearPlan()
        console.log('\n  Plan reset. API-pricing view is active.\n')
        return
      }

      if (id === 'custom') {
        if (opts?.monthlyUsd === undefined) {
          console.error('\n  Custom plans require --monthly-usd <positive number>.\n')
          process.exitCode = 1
          return
        }
        const monthlyUsd = opts.monthlyUsd
        if (!Number.isFinite(monthlyUsd) || monthlyUsd <= 0) {
          console.error(`\n  --monthly-usd must be a positive number; got ${opts.monthlyUsd}.\n`)
          process.exitCode = 1
          return
        }
        const provider = opts?.provider ?? 'all'
        if (!isPlanProvider(provider)) {
          console.error(`\n  --provider must be one of: all, claude, codex, cursor; got "${provider}".\n`)
          process.exitCode = 1
          return
        }
        await savePlan({
          id: 'custom',
          monthlyUsd,
          provider,
          resetDay,
          setAt: new Date().toISOString(),
        })
        console.log(`\n  Plan set to custom ($${monthlyUsd}/month, ${provider}, reset day ${resetDay}).`)
        console.log(`  Config saved to ${getConfigFilePath()}\n`)
        return
      }

      const preset = getPresetPlan(id)
      if (!preset) {
        console.error(`\n  Unknown preset "${id}".\n`)
        process.exitCode = 1
        return
      }

      await savePlan({
        ...preset,
        resetDay,
        setAt: new Date().toISOString(),
      })
      console.log(`\n  Plan set to ${planDisplayName(preset.id)} ($${preset.monthlyUsd}/month).`)
      console.log(`  Provider: ${preset.provider}`)
      console.log(`  Reset day: ${resetDay}`)
      console.log(`  Config saved to ${getConfigFilePath()}\n`)
    })
}
