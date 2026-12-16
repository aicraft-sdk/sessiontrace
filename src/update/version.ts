// The running sessiontrace version and plain x.y.z comparisons for the update check.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

let cached: string | undefined

/** package.json's version: next to the bundled cli.js in a build, two folders up from src/update in the repo. */
export function currentVersion(): string {
  if (cached) return cached
  for (const rel of ['./package.json', '../package.json', '../../package.json']) {
    try {
      const pkg = require(rel) as { name?: string; version?: string }
      if (pkg.name === 'sessiontrace' && typeof pkg.version === 'string') return (cached = pkg.version)
    } catch {
      // try the next place
    }
  }
  return (cached = '0.0.0')
}

const VERSION_RE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,64}))?$/

/** A plain semver version (x.y.z with an optional prerelease), safe to pass to npm as `sessiontrace@<v>`. */
export function isValidVersion(v: unknown): v is string {
  return typeof v === 'string' && VERSION_RE.test(v)
}

/**
 * Negative when a < b, 0 when equal, positive when a > b. A prerelease sorts before its release
 * (1.2.0-rc.1 < 1.2.0); two prereleases of one version compare as text, which is enough here.
 */
export function compareVersions(a: string, b: string): number {
  const pa = VERSION_RE.exec(a)
  const pb = VERSION_RE.exec(b)
  if (!pa || !pb) return 0
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i])
    if (d !== 0) return d
  }
  if (pa[4] === pb[4]) return 0
  if (pa[4] === undefined) return 1
  if (pb[4] === undefined) return -1
  return pa[4] < pb[4] ? -1 : 1
}
