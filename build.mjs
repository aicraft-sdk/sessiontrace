#!/usr/bin/env node
// Builds the publishable package into dist/:
//   dist/cli.js            the CLI, one ESM bundle (third-party deps bundled, Node builtins external)
//   dist/cursor-worker.js  the Cursor parse worker (built by the plugin in esbuild.config.cjs)
//   dist/index.js          the library entry (computeContextUsage, pricing, usage ledger), deps left external
//   dist/types/            declarations for the library entry
//   dist/package.json, README.md, CHANGELOG.md, LICENSE
// Run: node build.mjs   (npm run build). Publish from dist/: npm pack ./dist, npm publish ./dist.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const dist = join(root, 'dist')

// Mirrors the options the CLI was built with in the ai-craft monorepo (nx @nx/esbuild, thirdParty: true).
export const cliExternal = ['node:*', 'node:sqlite', 'sqlite', 'bufferutil', 'utf-8-validate']

export function cliOptions() {
  const extra = require('./esbuild.config.cjs')
  return {
    entryPoints: [join(root, 'src/cli.ts')],
    outfile: join(dist, 'cli.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: cliExternal,
    tsconfig: join(root, 'tsconfig.lib.json'),
    logLevel: 'warning',
    ...extra,
  }
}

export function libOptions() {
  return {
    entryPoints: [join(root, 'src/index.ts')],
    outfile: join(dist, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
    external: ['node:*'],
    tsconfig: join(root, 'tsconfig.lib.json'),
    logLevel: 'warning',
  }
}

/** The package.json that ships: no scripts or devDependencies, entry points relative to dist/. */
export function distPackageJson(pkg) {
  const out = { ...pkg }
  delete out.scripts
  delete out.devDependencies
  delete out.private
  out.main = './index.js'
  out.types = './types/index.d.ts'
  out.bin = Object.fromEntries(Object.keys(pkg.bin ?? {}).map((name) => [name, './cli.js']))
  out.exports = { '.': { types: './types/index.d.ts', import: './index.js' }, './package.json': './package.json' }
  out.files = ['**/*']
  return out
}

export async function build() {
  const esbuild = require('esbuild')
  rmSync(dist, { recursive: true, force: true })
  mkdirSync(dist, { recursive: true })
  await esbuild.build(cliOptions())
  await esbuild.build(libOptions())
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', join(root, 'tsconfig.lib.json'), '--emitDeclarationOnly', '--declarationMap', 'false', '--outDir', join(dist, 'types')], { stdio: 'inherit' })
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  writeFileSync(join(dist, 'package.json'), JSON.stringify(distPackageJson(pkg), null, 2) + '\n')
  for (const f of ['README.md', 'CHANGELOG.md', 'LICENSE']) copyFileSync(join(root, f), join(dist, f))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await build()
  console.log('built dist/')
}
