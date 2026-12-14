import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { globalSetupProblem, refuseUnusablePaths } from './cli-gate.js'

// The CLI refuses to run with an unusable HOME or an invalid TOKENTRACKER_*_DIR override (every command but `log`),
// before any config read, so nothing is created relative to the working directory.
const KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR'] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []

function program(): { report: Command; logStart: Command; logInit: Command; hook: Command } {
  const p = new Command()
  const report = p.command('report')
  const hook = p.command('hook-handler')
  const log = p.command('log')
  const logStart = log.command('start')
  const logInit = log.command('init')
  return { report, logStart, logInit, hook }
}

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  const home = mkdtempSync(join(tmpdir(), 'tt-gate-'))
  made.push(home)
  process.env['HOME'] = home
  delete process.env['TOKENTRACKER_CACHE_DIR']
  delete process.env['TOKENTRACKER_CONFIG_DIR']
})

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

describe('CLI path gate', () => {
  it('report with an empty HOME -> message, exit 1', () => {
    process.env['HOME'] = ''
    const { report } = program()
    const written: string[] = []
    const codes: number[] = []
    refuseUnusablePaths(report, { write: (t) => written.push(t), exit: (c) => { codes.push(c) } })
    expect(written).toEqual(['tokentracker: the home directory is empty or not an absolute path, so tokentracker data cannot be located (set HOME)\n'])
    expect(codes).toEqual([1])
  })

  it('an absolute override does not rescue an empty HOME (providers read data under HOME)', () => {
    process.env['HOME'] = ''
    process.env['TOKENTRACKER_CACHE_DIR'] = join(tmpdir(), 'tt-gate-override')
    expect(globalSetupProblem(program().report)).toMatch(/home directory is empty/)
  })

  it('log subcommands are exempt', () => {
    process.env['HOME'] = ''
    const { logStart, logInit } = program()
    const written: string[] = []
    const codes: number[] = []
    for (const cmd of [logStart, logInit]) {
      expect(globalSetupProblem(cmd)).toBeUndefined()
      refuseUnusablePaths(cmd, { write: (t) => written.push(t), exit: (c) => { codes.push(c) } })
    }
    expect(written).toEqual([])
    expect(codes).toEqual([])
  })

  it('hook-handler is exempt: it runs on every tool call and never reads the cache or config override', () => {
    const { hook } = program()
    process.env['TOKENTRACKER_CACHE_DIR'] = 'relative/cache'
    expect(globalSetupProblem(hook)).toBeUndefined()
    process.env['HOME'] = ''
    expect(globalSetupProblem(hook)).toBeUndefined()
  })

  it('relative override -> PathEnvError message', () => {
    process.env['TOKENTRACKER_CACHE_DIR'] = 'relative/cache'
    const { report } = program()
    expect(globalSetupProblem(report)).toBe('TOKENTRACKER_CACHE_DIR must be an absolute path or start with ~/ (got "relative/cache")')
    const written: string[] = []
    const codes: number[] = []
    refuseUnusablePaths(report, { write: (t) => written.push(t), exit: (c) => { codes.push(c) } })
    expect(written).toEqual(['tokentracker: TOKENTRACKER_CACHE_DIR must be an absolute path or start with ~/ (got "relative/cache")\n'])
    expect(codes).toEqual([1])
  })

  it('a usable environment passes silently', () => {
    const { report } = program()
    const written: string[] = []
    const codes: number[] = []
    expect(globalSetupProblem(report)).toBeUndefined()
    refuseUnusablePaths(report, { write: (t) => written.push(t), exit: (c) => { codes.push(c) } })
    expect([written, codes]).toEqual([[], []])
  })
})
