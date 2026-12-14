import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const pkgRoot = join(__dirname, '..')

describe('build configuration', () => {
  // build.mjs replaces the monorepo's nx project.json build target; these pin the same contract.
  const loadBuild = () => import(pathToFileURL(join(pkgRoot, 'build.mjs')).href)

  it('build.mjs bundles src/cli.ts into dist/cli.js as ESM for node22', async () => {
    const opts = (await loadBuild()).cliOptions()
    expect(opts.outfile).toBe(join(pkgRoot, 'dist', 'cli.js'))
    expect(opts.bundle).toBe(true)
    expect(opts.format).toBe('esm')
    expect(opts.target).toBe('node22')
  })

  it('build.mjs uses esbuild.config.cjs (banner and the worker/chmod plugins)', async () => {
    const opts = (await loadBuild()).cliOptions()
    expect(opts.banner.js).toContain('#!/usr/bin/env node')
    expect(opts.plugins.map((p: { name: string }) => p.name)).toEqual(['build-cursor-worker', 'chmod-cli'])
  })

  it('build has node:sqlite and the node:* wildcard in external', async () => {
    const { cliExternal } = await loadBuild()
    expect(cliExternal).toContain('node:sqlite')
    expect(cliExternal).toContain('node:*')
  })

  it('build has optional ws deps in external', async () => {
    const { cliExternal } = await loadBuild()
    // bufferutil and utf-8-validate are optional ws deps — not installed, must be external
    expect(cliExternal).toContain('bufferutil')
    expect(cliExternal).toContain('utf-8-validate')
  })

  it('the shipped package.json points the library at index.js and the bin at cli.js', async () => {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
    const out = (await loadBuild()).distPackageJson(pkg)
    expect(out.exports['.'].import).toBe('./index.js')
    expect(out.types).toBe('./types/index.d.ts')
    expect(out.bin).toEqual({ sessiontrace: './cli.js', tokentracker: './cli.js' })
    expect(out.devDependencies).toBeUndefined()
    expect(out.private).toBeUndefined()
  })

  it('react-devtools-core is stubbed via alias (in esbuild.config.cjs), not externalized', async () => {
    const { cliExternal: external } = await loadBuild()
    // Must NOT be in external (static ESM imports of externals fail at Node startup)
    expect(external).not.toContain('react-devtools-core')
    // Alias is in esbuild.config.cjs — verify the stub file exists and contains the connectToDevTools stub
    const stubPath = join(pkgRoot, 'src/__stubs__/react-devtools-core.js')
    const stubContent = readFileSync(stubPath, 'utf8')
    expect(stubContent).toContain('connectToDevTools')
  })

  it('esbuild.config.cjs has shebang banner with createRequire polyfill', () => {
    const configPath = join(pkgRoot, 'esbuild.config.cjs')
    const content = readFileSync(configPath, 'utf8')
    // Shebang must be first line in banner
    expect(content).toContain('#!/usr/bin/env node')
    // createRequire polyfill needed for CJS deps (commander, ws) in ESM output
    expect(content).toContain('createRequire')
  })

  it('tsconfig.json has jsx react-jsx', () => {
    const ts = JSON.parse(readFileSync(join(pkgRoot, 'tsconfig.json'), 'utf8'))
    expect(ts.compilerOptions.jsx).toBe('react-jsx')
  })

  it('tsconfig.lib.json has node type and skipLibCheck', () => {
    const ts = JSON.parse(readFileSync(join(pkgRoot, 'tsconfig.lib.json'), 'utf8'))
    expect(ts.compilerOptions.types).toContain('node')
    expect(ts.compilerOptions.skipLibCheck).toBe(true)
  })

  it('tsconfig.spec.json has noUncheckedIndexedAccess false', () => {
    const ts = JSON.parse(readFileSync(join(pkgRoot, 'tsconfig.spec.json'), 'utf8'))
    expect(ts.compilerOptions.noUncheckedIndexedAccess).toBe(false)
  })

  it('vite.config.ts includes src/**/*.spec pattern for co-located tests', () => {
    const content = readFileSync(join(pkgRoot, 'vite.config.ts'), 'utf8')
    expect(content).toContain('src/**/*.{test,spec}')
  })

  it('cli.ts uses ./package.json (not ../package.json) for dist compatibility', () => {
    const content = readFileSync(join(pkgRoot, 'src/cli.ts'), 'utf8')
    // After bundling, cli.js is at the same level as package.json.
    // require('../package.json') would look one dir up from dist/
    // which is dist/packages/ and does not contain package.json.
    expect(content).not.toContain("require('../package.json')")
    expect(content).toContain("require('./package.json')")
  })

  it('src/lib/tokentracker.ts scaffold stub has been deleted', () => {
    // NX generator creates a stub at src/lib/<name>.ts — must be removed before publication
    expect(existsSync(join(pkgRoot, 'src/lib/tokentracker.ts'))).toBe(false)
  })

  it('src/lib/tokentracker.spec.ts scaffold stub has been deleted', () => {
    // NX generator creates a stub spec at src/lib/<name>.spec.ts — must be removed before publication
    expect(existsSync(join(pkgRoot, 'src/lib/tokentracker.spec.ts'))).toBe(false)
  })
})
