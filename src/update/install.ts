// How this copy of sessiontrace was installed, and updating it when that is a global npm install the user can
// write to. Every other kind (the Mac app, npx, pnpm, a root-owned npm prefix) gets the command to run by hand.
import { execFile, spawn } from 'child_process'
import { access, constants, realpath } from 'fs/promises'
import { dirname, join, sep } from 'path'
import { isValidVersion } from './version.js'

export type InstallKind = 'app' | 'npm-global' | 'npx' | 'pnpm' | 'other'

export type InstallInfo = {
  kind: InstallKind
  /** The Update button (or `sessiontrace update`) can install the new version itself. */
  canUpdate: boolean
  /** What to run by hand instead, or null when there is nothing to run (the Mac app updates itself). */
  command: string | null
  note: string
}

export type InstallFacts = {
  app: boolean
  /** The real path of the running cli.js, or null when unknown. */
  cliPath: string | null
  /** `npm root -g`, or null when npm is not there. */
  npmRoot: string | null
  /** The global npm folders (packages and bin) are writable by this user. */
  npmWritable: boolean
}

const PKG = 'sessiontrace'

export function describeInstall(f: InstallFacts): InstallInfo {
  if (f.app) {
    return { kind: 'app', canUpdate: false, command: null, note: 'The Mac app updates itself, engine included: use Check for Updates in its menu bar menu or Settings.' }
  }
  const path = f.cliPath ?? ''
  if (path.includes(`${sep}_npx${sep}`)) {
    return { kind: 'npx', canUpdate: false, command: `npx ${PKG}@latest serve`, note: 'This copy runs through npx. Ask npx for @latest to get the newest version.' }
  }
  if (f.npmRoot && path.startsWith(join(f.npmRoot, PKG) + sep)) {
    if (f.npmWritable) {
      return { kind: 'npm-global', canUpdate: true, command: `npm install -g ${PKG}@latest`, note: 'Installed with npm install -g.' }
    }
    return { kind: 'npm-global', canUpdate: false, command: `sudo npm install -g ${PKG}@latest`, note: 'Installed with npm install -g into a folder that needs administrator rights, so the update has to run in a terminal.' }
  }
  if (path.includes(`${sep}pnpm${sep}`) || path.includes(`${sep}.pnpm${sep}`)) {
    return { kind: 'pnpm', canUpdate: false, command: `pnpm add -g ${PKG}@latest`, note: 'Installed with pnpm.' }
  }
  return { kind: 'other', canUpdate: false, command: `npm install -g ${PKG}@latest`, note: 'Update it the way you installed it, for example with npm.' }
}

function npmCommand(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

function npmRootGlobal(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(npmCommand(), ['root', '-g'], { timeout: 10_000, shell: process.platform === 'win32' }, (err, stdout) => {
      const root = String(stdout ?? '').trim()
      resolve(err || !root ? null : root)
    })
  })
}

async function writable(dir: string): Promise<boolean> {
  try {
    await access(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

let factsPromise: Promise<Omit<InstallFacts, 'app'>> | null = null

/** Looks once per process: the install does not move while it runs. */
export async function detectInstall(app: boolean): Promise<InstallInfo> {
  if (app) return describeInstall({ app, cliPath: null, npmRoot: null, npmWritable: false })
  factsPromise ??= (async () => {
    const script = process.argv[1]
    const cliPath = script ? await realpath(script).catch(() => null) : null
    const root = await npmRootGlobal()
    const npmRoot = root ? await realpath(root).catch(() => root) : null
    // npm writes the package into <root> and its command into <prefix>/bin (the prefix itself on Windows).
    const bin = npmRoot ? (process.platform === 'win32' ? dirname(npmRoot) : join(dirname(dirname(npmRoot)), 'bin')) : null
    const npmWritable = npmRoot !== null && bin !== null && (await writable(npmRoot)) && (await writable(bin))
    return { cliPath, npmRoot, npmWritable }
  })()
  return describeInstall({ app, ...(await factsPromise) })
}

export type InstallResult = { ok: boolean; output: string }

let installing = false

/** `npm install -g sessiontrace@<version>`; one at a time. The version is checked before it reaches npm. */
export function installVersion(version: string, timeoutMs = 180_000): Promise<InstallResult> {
  if (!isValidVersion(version)) return Promise.resolve({ ok: false, output: `not a version: ${String(version)}` })
  if (installing) return Promise.resolve({ ok: false, output: 'an update is already running' })
  installing = true
  return new Promise<InstallResult>((resolve) => {
    let output = ''
    const keep = (chunk: Buffer): void => { output = (output + chunk.toString('utf8')).slice(-4000) }
    // Windows runs npm.cmd through a shell; the version matched a strict pattern above, so it holds no shell syntax.
    const child = spawn(npmCommand(), ['install', '-g', `${PKG}@${version}`], {
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    })
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', (err) => resolve({ ok: false, output: `${output}\n${err.message}`.trim() }))
    child.on('close', (code, signal) => {
      resolve({ ok: code === 0, output: (signal ? `${output}\nstopped (${signal})` : output).trim() })
    })
  }).finally(() => { installing = false })
}
