import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// With HOME empty, os.homedir() is '' and every path built from it is relative to the working directory. The work log
// and serve must refuse to run that way instead of creating ./.cache, ./.claude or ./.config under the cwd.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'CLAUDE_CONFIG_DIR', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let deps: typeof import('./deps.js')
let serve: typeof import('../commands/serve.js')

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-eh2-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-eh2-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-eh2-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-eh2-claude-')
  isolateDataPathEnv(mkTmp)
  deps = await import('./deps.js')
  serve = await import('../commands/serve.js')
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

/** Runs `fn` with HOME empty and the redirecting variables removed, then restores them. */
async function withEmptyHome<T>(fn: () => T | Promise<T>, keep: string[] = []): Promise<T> {
  const before: Record<string, string | undefined> = {}
  const drop = ['TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', 'CLAUDE_CONFIG_DIR'].filter((k) => !keep.includes(k))
  for (const k of ['HOME', ...drop]) before[k] = process.env[k]
  process.env['HOME'] = ''
  for (const k of drop) delete process.env[k]
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const cwdListing = (): string[] => readdirSync(process.cwd()).sort()

describe('home helpers', () => {
  it('homeProblem is undefined with a normal HOME and a clear message with an empty one', async () => {
    expect(deps.homeProblem()).toBeUndefined()
    await withEmptyHome(() => expect(deps.homeProblem()).toMatch(/home directory is empty/))
  })

  it('the default CLAUDE.md path needs CLAUDE_CONFIG_DIR or a home', async () => {
    await withEmptyHome(() => expect(() => deps.defaultClaudeMdPath()).toThrow(deps.HomeUnavailableError))
    process.env['CLAUDE_CONFIG_DIR'] = '/fx-claude'
    await withEmptyHome(() => expect(deps.defaultClaudeMdPath()).toBe(join('/fx-claude', 'CLAUDE.md')), ['CLAUDE_CONFIG_DIR'])
  })

  it('the default Cursor rules dir always needs a home', async () => {
    await withEmptyHome(() => expect(() => deps.defaultRulesDirPath()).toThrow(/home directory is empty/))
  })
})

describe('serve and the work log deps with an empty HOME', () => {
  it('loadWorklogDeps rejects and creates nothing under the working directory', async () => {
    const before = cwdListing()
    await withEmptyHome(async () => {
      await expect(deps.loadWorklogDeps()).rejects.toThrow(deps.HomeUnavailableError)
    })
    expect(cwdListing()).toEqual(before)
  })

  it('serve refuses to start (exit 1, one clear stderr line) and listens on nothing', async () => {
    const before = cwdListing()
    const errors: string[] = []
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit:${code}`) }) as never)
    const err = vi.spyOn(console, 'error').mockImplementation((m: unknown) => { errors.push(String(m)) })
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const program = new Command()
      program.exitOverride()
      serve.register(program)
      await withEmptyHome(async () => {
        await expect(program.parseAsync(['node', 'tokentracker', 'serve', '--port', '0'])).rejects.toThrow('exit:1')
      })
    } finally {
      exit.mockRestore(); err.mockRestore(); log.mockRestore()
    }
    expect(errors.join('\n')).toMatch(/serve: .*home directory is empty/)
    expect(cwdListing()).toEqual(before)
  })
})
