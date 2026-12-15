#!/usr/bin/env node
// Prepares what the desktop app bundles as its engine, so users need no Node install:
//   desktop/src-tauri/engine/sessiontrace/   cli.js, cursor-worker.js, package.json, LICENSE (from `node build.mjs`)
//   desktop/src-tauri/binaries/sessiontrace-node-<target>   the official Node.js runtime for that target
// The Node download is checked against nodejs.org's SHASUMS256.txt and cached in desktop/.cache/.
//
// Usage: node desktop/scripts/prepare-engine.mjs [--target aarch64-apple-darwin|x86_64-apple-darwin|x86_64-unknown-linux-gnu]
//        (default: this machine). Tauri runs it as beforeBuildCommand / beforeDevCommand.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
const root = join(desktop, '..')
const tauriDir = join(desktop, 'src-tauri')

/** Node.js release bundled with the app. Node 22 LTS: `node:sqlite` (Cursor, OpenCode) is built in. */
export const NODE_VERSION = readFileSync(join(desktop, 'node-version'), 'utf8').trim()

const NODE_PLATFORMS = {
  'aarch64-apple-darwin': 'darwin-arm64',
  'x86_64-apple-darwin': 'darwin-x64',
  'x86_64-unknown-linux-gnu': 'linux-x64', // development builds only; the app ships for macOS
  'aarch64-unknown-linux-gnu': 'linux-arm64',
}

export function hostTarget() {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu'
  throw new Error(`no desktop build for ${process.platform}/${process.arch} yet (macOS first)`)
}

function parseTarget(argv) {
  const i = argv.indexOf('--target')
  // Tauri passes the target triple in TAURI_ENV_TARGET_TRIPLE to before*Command hooks.
  const t = i >= 0 ? argv[i + 1] : process.env.TAURI_ENV_TARGET_TRIPLE || hostTarget()
  if (!NODE_PLATFORMS[t]) throw new Error(`unknown target ${t}; expected one of ${Object.keys(NODE_PLATFORMS).join(', ')}`)
  return t
}

async function download(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`GET ${url}: ${res.status} ${res.statusText}`)
  return Buffer.from(await res.arrayBuffer())
}

/** Expected sha256 of `file` from a SHASUMS256.txt body. */
export function expectedSha(shasums, file) {
  for (const line of shasums.split('\n')) {
    const [sum, name] = line.trim().split(/\s+/)
    if (name === file) return sum
  }
  throw new Error(`${file} is not listed in SHASUMS256.txt`)
}

async function nodeBinary(target) {
  const plat = NODE_PLATFORMS[target]
  const base = `node-v${NODE_VERSION}-${plat}`
  const file = `${base}.tar.gz`
  const cacheDir = join(desktop, '.cache')
  const cached = join(cacheDir, `${base}-node`)
  if (existsSync(cached)) return cached
  const dist = `https://nodejs.org/dist/v${NODE_VERSION}`
  const [shasums, tarball] = await Promise.all([download(`${dist}/SHASUMS256.txt`), download(`${dist}/${file}`)])
  const want = expectedSha(shasums.toString('utf8'), file)
  const got = createHash('sha256').update(tarball).digest('hex')
  if (got !== want) throw new Error(`${file}: sha256 ${got} does not match SHASUMS256.txt (${want})`)
  const tmp = mkdtempSync(join(tmpdir(), 'sessiontrace-node-'))
  try {
    writeFileSync(join(tmp, file), tarball)
    execFileSync('tar', ['-xzf', join(tmp, file), '-C', tmp, `${base}/bin/node`])
    mkdirSync(cacheDir, { recursive: true })
    copyFileSync(join(tmp, base, 'bin', 'node'), cached)
    chmodSync(cached, 0o755)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  return cached
}

export async function prepare(target) {
  const { build } = await import(pathToFileURL(join(root, 'build.mjs')).href)
  await build()
  const engine = join(tauriDir, 'engine', 'sessiontrace')
  rmSync(join(tauriDir, 'engine'), { recursive: true, force: true })
  mkdirSync(engine, { recursive: true })
  for (const f of ['cli.js', 'cursor-worker.js', 'package.json', 'LICENSE']) copyFileSync(join(root, 'dist', f), join(engine, f))

  const binDir = join(tauriDir, 'binaries')
  mkdirSync(binDir, { recursive: true })
  const out = join(binDir, `sessiontrace-node-${target}`)
  copyFileSync(await nodeBinary(target), out)
  chmodSync(out, 0o755)
  return { engine, node: out }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = parseTarget(process.argv.slice(2))
  const { engine, node } = await prepare(target)
  console.log(`engine ready: ${engine}\nnode ${NODE_VERSION} (${target}): ${node}`)
}
