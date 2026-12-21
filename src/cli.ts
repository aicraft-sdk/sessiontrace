import { Command } from 'commander'
import { setModelAliases } from './models.js'
import { readConfig } from './config.js'
import { refuseUnusablePaths, noteLegacyMoves } from './cli-gate.js'
import { migrateLegacyDirs } from './paths.js'
import { loadCurrency } from './currency.js'
import { createRequire } from 'node:module'

// Node version guard: warn when running on Node < 22 (Cursor/OpenCode SQLite support requires Node ≥22)
const _nodeMajor = parseInt(process.versions.node.split('.')[0] ?? '0', 10)
if (_nodeMajor < 22) {
  process.stderr.write(
    `sessiontrace: Node ≥22 is required for Cursor/OpenCode SQLite support (you are on v${process.versions.node}). Run \`nvm use 22.14.0\` and restart. Claude/Codex providers still work on Node 20.\n`
  )
}

const require = createRequire(import.meta.url)
const { version } = require('./package.json')

import { register as registerReport } from './commands/report.js'
import { register as registerStatus } from './commands/status.js'
import { register as registerToday } from './commands/today.js'
import { register as registerMonth } from './commands/month.js'
import { register as registerBilling } from './commands/billing.js'
import { register as registerExport } from './commands/export.js'
import { register as registerCurrency } from './commands/currency.js'
import { register as registerModelAlias } from './commands/model-alias.js'
import { register as registerPlan } from './commands/plan.js'
import { register as registerOptimize } from './commands/optimize.js'
import { register as registerHoldout } from './commands/holdout.js'
import { register as registerCompare } from './commands/compare.js'
import { register as registerYield } from './commands/yield.js'
import { register as registerBranches } from './commands/branches.js'
import { register as registerHookHandler } from './commands/hook-handler.js'
import { register as registerInitHooks } from './commands/init-hooks.js'
import { register as registerServe } from './commands/serve.js'
import { register as registerReindex } from './commands/reindex.js'
import { register as registerTag } from './commands/tag.js'
import { register as registerDoctor } from './commands/doctor.js'
import { register as registerAlerts } from './commands/alerts.js'
import { register as registerSearch } from './commands/search.js'
import { register as registerCloud } from './commands/cloud.js'
import { register as registerTimeline } from './commands/timeline.js'
import { register as registerSummarize } from './commands/summarize.js'
import { register as registerPatterns } from './commands/patterns.js'
import { register as registerValidate } from './commands/validate.js'
import { register as registerUsageLedger } from './commands/usage-ledger.js'
import { register as registerContext } from './commands/context.js'
import { register as registerTheme } from './commands/theme.js'
import { register as registerTop } from './commands/top.js'
import { register as registerPorts } from './commands/ports.js'
import { register as registerProxy } from './commands/proxy.js'
import { register as registerLog, skipsGlobalSetup } from './commands/log.js'
import { register as registerMcp } from './commands/mcp.js'
import { register as registerUpdate } from './commands/update.js'
import { register as registerPricing } from './commands/pricing.js'
import { readEnv } from './env-names.js'

const program = new Command()
  .name('sessiontrace')
  .description('See where your AI coding tokens go - by task, tool, model, and project')
  .version(version)
  .option('--verbose', 'print warnings to stderr on read failures and skipped files')

program.hook('preAction', async (thisCommand, actionCommand) => {
  // An empty/relative HOME or an invalid TOKENTRACKER_*_DIR override: say so and stop, before anything reads or writes a path.
  refuseUnusablePaths(actionCommand)
  // Move the old ~/.cache/tokentracker and ~/.config/tokentracker to the sessiontrace names, once. Not from the hook
  // handler (it runs on every tool call, often in parallel) or `log`: their next regular command does it.
  if (actionCommand.name() !== 'hook-handler' && !skipsGlobalSetup(actionCommand)) noteLegacyMoves(migrateLegacyDirs())
  // `log` is called by agents mid-task: no config read and no exchange-rate fetch here, so nothing in this setup can fail
  // before the append (resolving the default report log path can, and `log` then exits 1 plainly).
  if (skipsGlobalSetup(actionCommand)) return
  // `mcp` speaks JSON-RPC on stdout and does its own setup (model aliases, no exchange-rate fetch: it reports USD).
  if (actionCommand.name() === 'mcp') return
  // `update` only talks to the npm registry and npm: no config beyond its own toggle, no exchange rates.
  if (actionCommand.name() === 'update') return
  // `pricing` reads and downloads the price list itself and never needs exchange rates.
  if (actionCommand.name() === 'pricing' || actionCommand.parent?.name() === 'pricing') return
  const config = await readConfig()
  setModelAliases(config.modelAliases ?? {})
  if (thisCommand.opts<{ verbose?: boolean }>().verbose) {
    process.env['SESSIONTRACE_VERBOSE'] = '1'
  }
  await loadCurrency()
})

registerReport(program)
registerStatus(program)
registerToday(program)
registerMonth(program)
registerBilling(program)
registerExport(program)
registerCurrency(program)
registerModelAlias(program)
registerPlan(program)
registerOptimize(program)
registerHoldout(program)
registerCompare(program)
registerYield(program)
registerBranches(program)
registerHookHandler(program)
registerInitHooks(program)
registerServe(program)
registerReindex(program)
registerTag(program)
registerDoctor(program)
registerAlerts(program)
registerSearch(program)
registerCloud(program)
registerTimeline(program)
registerSummarize(program)
registerPatterns(program)
registerValidate(program)
registerUsageLedger(program)
registerContext(program)
registerTheme(program)
registerTop(program)
registerPorts(program)
registerProxy(program)
registerLog(program)
registerMcp(program)
registerUpdate(program)
registerPricing(program)

program.parse()
