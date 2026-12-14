import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The Cursor worker thread must ship with the CLI: the esbuild config builds cursor-worker.js next to cli.js,
// and the package contents (`files`) include it. The CLI is one esbuild bundle, so a worker that is not built
// as its own entry would be missing at runtime and every Cursor parse would fail.

const pkgRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const req = createRequire(import.meta.url)

type PluginBuild = { initialOptions: Record<string, unknown>; onEnd(cb: (r: { errors: unknown[] }) => void): void }
type Plugin = { name: string; setup(build: PluginBuild): void }

describe('cursor worker in the build', () => {
  let out: string
  beforeEach(() => { out = mkdtempSync(join(tmpdir(), 'tt-build-worker-')) })
  afterEach(() => { rmSync(out, { recursive: true, force: true }) })

  it('the esbuild config has a plugin that builds cursor-worker.js next to the main output', () => {
    const config = req(join(pkgRoot, 'esbuild.config.cjs')) as { plugins: Plugin[] }
    const plugin = config.plugins.find((p) => p.name === 'build-cursor-worker')
    expect(plugin).toBeDefined()
    const ends: Array<(r: { errors: unknown[] }) => void> = []
    plugin!.setup({ initialOptions: { outfile: join(out, 'cli.js') }, onEnd: (cb) => { ends.push(cb) } })
    expect(ends).toHaveLength(1)

    ends[0]({ errors: [] })
    const worker = join(out, 'cursor-worker.js')
    expect(existsSync(worker)).toBe(true)
    const text = readFileSync(worker, 'utf8')
    expect(text).toContain('worker_threads') // it is the worker entry, bundled with its dependencies
    expect(text).toContain('cursorDiskKV')
    expect(text).not.toMatch(/from\s*['"]\.\.?\//) // self-contained: no relative imports left to resolve
  })

  it('does not build the worker when the main build failed', () => {
    const config = req(join(pkgRoot, 'esbuild.config.cjs')) as { plugins: Plugin[] }
    const plugin = config.plugins.find((p) => p.name === 'build-cursor-worker')!
    const ends: Array<(r: { errors: unknown[] }) => void> = []
    plugin.setup({ initialOptions: { outfile: join(out, 'cli.js') }, onEnd: (cb) => { ends.push(cb) } })
    ends[0]({ errors: [new Error('main build failed')] })
    expect(existsSync(join(out, 'cursor-worker.js'))).toBe(false)
  })

  it('the published package includes every built file (the shipped package.json files is "**/*")', async () => {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
    const { distPackageJson } = await import(pathToFileURL(join(pkgRoot, 'build.mjs')).href)
    expect(distPackageJson(pkg).files).toContain('**/*')
  })

  it('the worker entry exists in the source tree and is the one the build config names', () => {
    const { WORKER_ENTRY } = req(join(pkgRoot, 'build-cursor-worker.cjs')) as { WORKER_ENTRY: string }
    expect(existsSync(join(pkgRoot, WORKER_ENTRY))).toBe(true)
    expect(WORKER_ENTRY).toBe('src/providers/cursor-worker.ts')
  })
})
