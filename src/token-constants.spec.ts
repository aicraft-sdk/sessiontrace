import { describe, expect, it, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  DEFAULT_TOKEN_CONSTANTS,
  TOKEN_CONSTANTS,
  loadTokenConstants,
  CALIBRATION_FILENAME,
} from './token-constants.js'

const roots: string[] = []

function makeCacheDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-token-constants-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('DEFAULT_TOKEN_CONSTANTS', () => {
  it('defaults modelContext to 200_000 (matches every other call site in the package)', () => {
    // context-usage.ts, menubar-json.ts, commands/context.ts, live-sessions.ts all
    // default to 200_000 — Claude's standard context window. context-budget.ts's
    // old 1_000_000 default only applies with the long-context beta header and was
    // never the correct base default. Reconciled here as the single source of truth.
    expect(DEFAULT_TOKEN_CONSTANTS.defaultModelContext).toBe(200_000)
  })

  it('carries the same base sizing constants both estimators used to duplicate', () => {
    expect(DEFAULT_TOKEN_CONSTANTS.charsPerToken).toBe(4)
    expect(DEFAULT_TOKEN_CONSTANTS.systemBaseTokens).toBe(10400)
    expect(DEFAULT_TOKEN_CONSTANTS.toolTokensOverhead).toBe(400)
    expect(DEFAULT_TOKEN_CONSTANTS.builtInToolCount).toBe(30)
    expect(DEFAULT_TOKEN_CONSTANTS.mcpToolsPerServer).toBe(5)
  })
})

describe('loadTokenConstants — calibration file absent', () => {
  it('falls back to DEFAULT_TOKEN_CONSTANTS when no calibration file exists in the cache dir', () => {
    const cacheDir = makeCacheDir()
    const result = loadTokenConstants(cacheDir)
    expect(result).toEqual(DEFAULT_TOKEN_CONSTANTS)
  })
})

describe('loadTokenConstants — calibration file present', () => {
  it('merges valid numeric overrides from a captured calibration file over the defaults', () => {
    const cacheDir = makeCacheDir()
    fs.writeFileSync(
      path.join(cacheDir, CALIBRATION_FILENAME),
      JSON.stringify({ toolTokensOverhead: 512, systemBaseTokens: 9800 }),
    )
    const result = loadTokenConstants(cacheDir)
    expect(result.toolTokensOverhead).toBe(512)
    expect(result.systemBaseTokens).toBe(9800)
    // Unspecified fields keep their default value.
    expect(result.charsPerToken).toBe(DEFAULT_TOKEN_CONSTANTS.charsPerToken)
    expect(result.defaultModelContext).toBe(DEFAULT_TOKEN_CONSTANTS.defaultModelContext)
  })

  it('ignores malformed JSON and falls back to defaults instead of throwing', () => {
    const cacheDir = makeCacheDir()
    fs.writeFileSync(path.join(cacheDir, CALIBRATION_FILENAME), '{ not valid json')
    expect(() => loadTokenConstants(cacheDir)).not.toThrow()
    expect(loadTokenConstants(cacheDir)).toEqual(DEFAULT_TOKEN_CONSTANTS)
  })

  it('ignores non-numeric or unknown keys in the calibration file (defensive against a hostile/corrupt cache file)', () => {
    const cacheDir = makeCacheDir()
    fs.writeFileSync(
      path.join(cacheDir, CALIBRATION_FILENAME),
      JSON.stringify({ toolTokensOverhead: 'not-a-number', __proto__: { polluted: true }, madeUpKey: 999 }),
    )
    const result = loadTokenConstants(cacheDir)
    expect(result.toolTokensOverhead).toBe(DEFAULT_TOKEN_CONSTANTS.toolTokensOverhead)
    expect((result as unknown as Record<string, unknown>)['madeUpKey']).toBeUndefined()
    expect((result as unknown as Record<string, unknown>)['polluted']).toBeUndefined()
  })
})

describe('loadTokenConstants — cacheDir resolver throws (crash-on-load regression guard)', () => {
  it('does not crash module load or loadTokenConstants() when the default cacheDir resolver throws (e.g. unresolvable homedir)', async () => {
    const origCacheDir = process.env['TOKENTRACKER_CACHE_DIR']
    delete process.env['TOKENTRACKER_CACHE_DIR']
    // Cache-busting query string forces a genuinely fresh module instance
    // for THIS import only, without vi.resetModules() — which would also
    // evict the file-level static import's cached instance and break the
    // sibling "module-level singleton" test's reference-equality check.
    vi.doMock('node:os', () => ({
      homedir: () => {
        throw new Error('no resolvable home directory')
      },
    }))

    try {
      // The bug: `loadTokenConstants(cacheDir = getCacheDir())` evaluated
      // getCacheDir() in the call prologue, outside the function's own
      // try/catch — so a throwing homedir() propagated straight out of the
      // `export const TOKEN_CONSTANTS = loadTokenConstants()` module-load
      // statement, crashing every tokentracker command, not just proxy.
      // Built from a non-literal expression so TypeScript treats the
      // import() result as `Promise<any>` instead of trying (and failing)
      // to resolve type declarations for the cache-busting query suffix.
      const crashOnLoadTestPath = './token-constants.js' + '?crash-on-load-test'
      const mod = await import(crashOnLoadTestPath)
      expect(mod.TOKEN_CONSTANTS).toEqual(mod.DEFAULT_TOKEN_CONSTANTS)
      expect(() => mod.loadTokenConstants()).not.toThrow()
      expect(mod.loadTokenConstants()).toEqual(mod.DEFAULT_TOKEN_CONSTANTS)
    } finally {
      vi.doUnmock('node:os')
      if (origCacheDir === undefined) delete process.env['TOKENTRACKER_CACHE_DIR']
      else process.env['TOKENTRACKER_CACHE_DIR'] = origCacheDir
    }
  })
})

describe('TOKEN_CONSTANTS — module-level singleton', () => {
  it('is a single stable reference across repeated imports of this module', async () => {
    const again = await import('./token-constants.js')
    expect(again.TOKEN_CONSTANTS).toBe(TOKEN_CONSTANTS)
  })
})

// IMPORTANT: this describe block must stay LAST in the file. Unlike the
// crash-on-load test above (which uses a cache-busting query suffix to avoid
// vi.resetModules()), calibration.ts's own nested `from '../token-constants.js'`
// import must ALSO observe the mocked `node:os` — which only happens if that
// unsuffixed specifier is itself evicted from the module cache. That requires
// a real vi.resetModules(), which invalidates the file's original static
// `TOKEN_CONSTANTS` import used by the singleton test above — so this block
// must run after it, not before.
describe('calibration surface — cacheDir resolver throws (shared regression across loadTokenConstants, calibrationPath, writeCalibrationFile)', () => {
  it('resolves getCacheDir() inside each function body — no bare crash when the default cacheDir resolver throws and no explicit cacheDir is passed', async () => {
    const origCacheDir = process.env['TOKENTRACKER_CACHE_DIR']
    delete process.env['TOKENTRACKER_CACHE_DIR']

    vi.resetModules()
    vi.doMock('node:os', () => ({
      homedir: () => {
        throw new Error('no resolvable home directory')
      },
    }))

    try {
      const constantsMod = await import('./token-constants.js')
      const calibrationMod = await import('./proxy/calibration.js')

      // loadTokenConstants(): its own internal try/catch swallows the throw
      // and falls back to defaults — this is the exact bug the round-1 fix
      // (and its own crash-on-load test above) targeted.
      expect(() => constantsMod.loadTokenConstants()).not.toThrow()
      expect(constantsMod.loadTokenConstants()).toEqual(constantsMod.DEFAULT_TOKEN_CONSTANTS)

      // calibrationPath() and writeCalibrationFile() have no internal
      // fallback by design (they're thin path/write helpers that must
      // surface real fs errors) — calling them with no explicit cacheDir
      // still raises the real error, but as a normal, catchable JS
      // throw/rejection, never as a bare, unhandled crash. That's what
      // resolving getCacheDir() inside the function body (instead of as a
      // default-parameter expression) guarantees.
      expect(() => constantsMod.calibrationPath()).toThrow(/no resolvable home directory/)
      await expect(calibrationMod.writeCalibrationFile({ toolTokensOverhead: 1 })).rejects.toThrow(
        /no resolvable home directory/,
      )
    } finally {
      vi.doUnmock('node:os')
      vi.resetModules()
      if (origCacheDir === undefined) delete process.env['TOKENTRACKER_CACHE_DIR']
      else process.env['TOKENTRACKER_CACHE_DIR'] = origCacheDir
    }
  })
})
