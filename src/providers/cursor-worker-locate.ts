import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Where the Cursor worker script lives.
//   built CLI (dist/cli.js): cursor-worker.js is a sibling, resolved from
//     import.meta.url of the running bundle, so a copied dist directory keeps working;
//   from source (vitest, tsx): import.meta.url is a .ts file, so the worker entry is bundled once per version
//     of its sources into a reusable temp dir with the same esbuild options as the production build.

export const WORKER_FILE = 'cursor-worker.js'

export function isSourceRun(metaUrl: string): boolean {
  return /\.[cm]?tsx?$/.test(new URL(metaUrl).pathname)
}

let sourceBuild: Promise<URL> | null = null

async function buildFromSource(metaUrl: string): Promise<URL> {
  const req = createRequire(metaUrl)
  // package root = src/providers/../..; the path is computed so a bundler never follows it.
  const helper = ['..', '..', 'build-cursor-worker.cjs'].join('/')
  const { buildCursorWorker } = req(helper) as { buildCursorWorker(root: string, outfile: string): unknown }
  const root = fileURLToPath(new URL('../..', metaUrl))
  // One reusable directory per version of the worker's sources (not one per process): killed test workers never run
  // exit handlers, so a per-process temp dir leaked. The build is written under a private name, then renamed.
  const inputs = ['src/providers/cursor-worker.ts', 'src/providers/cursor-task.ts', 'src/providers/cursor-db.ts', 'src/sqlite.ts', 'build-cursor-worker.cjs']
  const key = createHash('sha1')
    .update(inputs.map((f) => { const st = statSync(join(root, f)); return `${f}:${st.size}:${st.mtimeMs}` }).join('|'))
    .digest('hex')
    .slice(0, 12)
  const dir = join(tmpdir(), `tt-cursor-worker-${key}`)
  const outfile = join(dir, 'cursor-worker.mjs')
  if (!existsSync(outfile)) {
    mkdirSync(dir, { recursive: true })
    const mine = join(dir, `cursor-worker.${process.pid}.${Date.now()}.mjs`)
    buildCursorWorker(root, mine)
    renameSync(mine, outfile)
  }
  return pathToFileURL(outfile)
}

/** Test seam: forgets the memoized source build (the reusable directory stays). */
export function resetSourceWorkerForTesting(): void {
  sourceBuild = null
}

export async function defaultWorkerUrl(metaUrl: string = import.meta.url): Promise<URL> {
  if (!isSourceRun(metaUrl)) {
    const url = new URL(`./${WORKER_FILE}`, metaUrl)
    if (!existsSync(fileURLToPath(url))) throw new Error(`Cursor worker not found next to the CLI: ${fileURLToPath(url)}`)
    return url
  }
  sourceBuild ??= buildFromSource(metaUrl).catch((err) => {
    sourceBuild = null
    throw err
  })
  return sourceBuild
}
