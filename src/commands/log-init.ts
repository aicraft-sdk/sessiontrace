import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CURSOR_RULE_NAME, INSTRUCTION_TEXT, MarkerError, cursorRuleText, removeMarkedBlock, upsertMarkedBlock,
} from '../worklog/agent-instructions.js'
import { HomeUnavailableError, defaultAgentSetupPaths, defaultClaudeMdPath, defaultRulesDirPath } from '../worklog/deps.js'

// `tokentracker log init`: opt-in agent setup. Default is print-only; every write needs an explicit flag.
// Paths come from flags, else from worklog/deps.ts (the only home reader), so specs pass temp paths.

export interface LogInitOpts {
  installClaude?: boolean
  installCursor?: boolean
  uninstall?: boolean
  claudeMd?: string
  rulesDir?: string
}

export interface InitIo {
  stdout: (s: string) => void
  stderr: (s: string) => void
}

export const defaultInitPaths = defaultAgentSetupPaths

// Files are handled as latin1: every byte becomes one character and back, so a CLAUDE.md that is not valid UTF-8
// (Latin-1 text, a BOM, a NUL, stray bytes) round-trips byte for byte. The block itself is ASCII.
function readIfExists(file: string): string | undefined {
  try {
    return readFileSync(file).toString('latin1')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function installClaude(file: string, io: InitIo): void {
  const current = readIfExists(file)
  const next = upsertMarkedBlock(current ?? '')
  if (next === current) {
    io.stdout(`tokentracker log init: ${file} already up to date\n`)
    return
  }
  mkdirSync(dirname(file), { recursive: true })
  // The first change to an existing file keeps a copy of the original; later runs never overwrite it.
  // copyFileSync is byte-identical and keeps the file's permission bits (a 0600 CLAUDE.md gets a 0600 .bak).
  if (current !== undefined && !existsSync(`${file}.bak`)) copyFileSync(file, `${file}.bak`, constants.COPYFILE_EXCL)
  writeFileSync(file, next, 'latin1')
  io.stdout(`tokentracker log init: updated ${file}\n`)
}

function installCursor(dir: string, io: InitIo): void {
  const file = join(dir, CURSOR_RULE_NAME)
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, cursorRuleText())
  io.stdout(`tokentracker log init: wrote ${file}\n`)
}

function uninstall(claudeMd: string | undefined, rulesDir: string | undefined, io: InitIo): void {
  // Validate the CLAUDE.md first, so an unbalanced file stops the command before the rule file is removed.
  const current = claudeMd === undefined ? undefined : readIfExists(claudeMd)
  const next = current === undefined ? undefined : removeMarkedBlock(current)
  if (claudeMd !== undefined && current !== undefined && next !== undefined && next !== current) {
    writeFileSync(claudeMd, next, 'latin1')
    io.stdout(`tokentracker log init: removed the block from ${claudeMd}\n`)
  }
  if (rulesDir !== undefined) {
    const rule = join(rulesDir, CURSOR_RULE_NAME)
    if (existsSync(rule)) {
      rmSync(rule)
      io.stdout(`tokentracker log init: removed ${rule}\n`)
    }
  }
}

/** Returns the exit code: 0 done, 1 filesystem error or unbalanced markers, 2 usage error. */
export function runLogInit(opts: LogInitOpts, io: InitIo): number {
  if (opts.uninstall && (opts.installClaude || opts.installCursor)) {
    io.stderr('tokentracker log init: --uninstall cannot be combined with --install-claude or --install-cursor\n')
    return 2
  }
  if (!opts.uninstall && !opts.installClaude && !opts.installCursor) {
    io.stdout(`${INSTRUCTION_TEXT}\n`)
    return 0
  }
  // Only the targets the user selected are touched. Install: the flag names the target. Uninstall: a path flag names
  // its target; with no path flag at all, both defaults.
  const bothDefaults = opts.uninstall && opts.claudeMd === undefined && opts.rulesDir === undefined
  const doClaude = opts.uninstall ? bothDefaults || opts.claudeMd !== undefined : opts.installClaude === true
  const doCursor = opts.uninstall ? bothDefaults || opts.rulesDir !== undefined : opts.installCursor === true
  for (const [flag, value] of [['--claude-md', opts.claudeMd], ['--rules-dir', opts.rulesDir]] as const) {
    if (value !== undefined && value.trim() === '') {
      io.stderr(`tokentracker log init: ${flag} must not be empty\n`)
      return 2
    }
  }
  let claudeMd = ''
  try {
    // Defaults are resolved only for the targets in use; an empty HOME refuses instead of resolving to the working directory.
    claudeMd = opts.claudeMd ?? (doClaude ? defaultClaudeMdPath() : '')
    const rulesDir = opts.rulesDir ?? (doCursor ? defaultRulesDirPath() : '')
    if (opts.uninstall) uninstall(doClaude ? claudeMd : undefined, doCursor ? rulesDir : undefined, io)
    if (opts.installClaude) installClaude(claudeMd, io)
    if (opts.installCursor) installCursor(rulesDir, io)
    return 0
  } catch (err) {
    if (err instanceof HomeUnavailableError) {
      io.stderr(`tokentracker log init: ${err.message}\n`)
      return 1
    }
    if (err instanceof MarkerError) {
      io.stderr(`tokentracker log init: ${claudeMd}: ${err.message}\n`)
      return 1
    }
    const e = err as NodeJS.ErrnoException
    if (typeof e.code === 'string' && /^E[A-Z0-9]+$/.test(e.code)) {
      io.stderr(`tokentracker log init: could not write ${e.path ?? 'the file'} (${e.code})\n`)
      return 1
    }
    throw err
  }
}
