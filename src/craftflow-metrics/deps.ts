import { readConfig } from '../config.js'
import { homeProblem } from '../paths.js'
import type { CraftflowConfigSection, CraftflowEnvInputs } from './roots.js'
import { readEnv } from '../env-names.js'

// Env/config boundary of the Craftflow view (the counterpart of worklog/deps.ts): the ONLY module under
// craftflow-metrics that reads process.env, homedir() or config.json. Everything else (roots, collector, aggregate,
// params) receives plain values, so specs inject them and never touch the real environment or a real config file.
// env-isolation.spec.ts enforces this and classifies the two variables read here.

/** TOKENTRACKER_CRAFTFLOW_ROOTS and TOKENTRACKER_CRAFTFLOW_EXCLUDE as set right now (undefined = not set). */
export function readCraftflowEnv(): CraftflowEnvInputs {
  const roots = readEnv('CRAFTFLOW_ROOTS')
  const exclude = readEnv('CRAFTFLOW_EXCLUDE')
  return { ...(roots !== undefined ? { roots } : {}), ...(exclude !== undefined ? { exclude } : {}) }
}

/**
 * The craftflowMetrics section of config.json. It is not read at all when the environment already decides both
 * things it could supply (named roots and the exclude list), so a run with both variables set is independent of
 * the user's config file. An empty HOME never reads ./.config. The section is returned as written (even a wrong
 * shape): roots.ts validates it and reports what it ignores.
 */
export async function loadCraftflowConfig(env: CraftflowEnvInputs): Promise<CraftflowConfigSection | undefined> {
  const rootsNamed = env.roots !== undefined && env.roots.trim() !== ''
  if (rootsNamed && env.exclude !== undefined) return undefined
  if (homeProblem() !== undefined) return undefined
  return (await readConfig()).craftflowMetrics
}
