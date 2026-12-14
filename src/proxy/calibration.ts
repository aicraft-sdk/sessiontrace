import { mkdir, writeFile, rename } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'

import { getCacheDir, calibrationPath, type TokenConstants } from '../token-constants.js'

/**
 * Persist derived calibration overrides to the gitignored
 * `~/.cache/tokentracker/token-calibration.json` cache file (never the repo —
 * see the secrets-discipline note in commands/proxy.ts). Only the numeric
 * TokenConstants overrides are written — never raw captured request bodies.
 *
 * Atomic tmp+rename with a random suffix, mirroring optimize/settings-writer.ts
 * and ai/summary.ts's existing write pattern in this package.
 */
export async function writeCalibrationFile(
  overrides: Partial<TokenConstants>,
  cacheDir?: string,
): Promise<string> {
  // Resolve inside the function body, not as a default-parameter expression
  // — matches the loadTokenConstants()/calibrationPath() pattern in
  // token-constants.ts: getCacheDir() resolves through paths.ts, which throws
  // when there is no usable home directory and no override. A default-parameter
  // expression evaluates in the call prologue, outside this function's own
  // control (and any caller try/catch).
  const dir = cacheDir ?? getCacheDir()
  await mkdir(dir, { recursive: true })
  const finalPath = calibrationPath(dir)
  const tmpPath = `${finalPath}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmpPath, JSON.stringify(overrides, null, 2), 'utf-8')
  await rename(tmpPath, finalPath)
  return finalPath
}
