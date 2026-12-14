import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Command } from 'commander'
import { register as registerTag } from './tag.js'
import { getMetadataPath } from '../metadata/store.js'
import { resetSingletonForTesting } from '../timeline/index/db.js'

let configDir: string
let originalConfigDir: string | undefined
let originalIndexDb: string | undefined
let stdoutBuf: string[] = []
let stderrBuf: string[] = []
let originalLog: typeof console.log
let originalErr: typeof console.error
let originalExitCode: typeof process.exitCode
let originalStderrWrite: typeof process.stderr.write

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'tt-tag-cmd-test-'))
  originalConfigDir = process.env['TOKENTRACKER_CONFIG_DIR']
  process.env['TOKENTRACKER_CONFIG_DIR'] = configDir
  // tag mirrors into the SQLite index through the default path: keep it inside this test's temp dir.
  originalIndexDb = process.env['TOKENTRACKER_INDEX_DB']
  process.env['TOKENTRACKER_INDEX_DB'] = join(configDir, 'index.sqlite')
  resetSingletonForTesting()
  stdoutBuf = []
  stderrBuf = []
  originalLog = console.log
  originalErr = console.error
  originalExitCode = process.exitCode
  originalStderrWrite = process.stderr.write
  console.log = (...args: unknown[]) => { stdoutBuf.push(args.map(String).join(' ')) }
  console.error = (...args: unknown[]) => { stderrBuf.push(args.map(String).join(' ')) }
  // process.stderr.write is used for the rejection messages (matches
  // hook-handler/reindex pattern in this repo).
  process.stderr.write = ((chunk: unknown) => {
    stderrBuf.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  }) as typeof process.stderr.write
  process.exitCode = undefined
})

afterEach(() => {
  if (originalConfigDir === undefined) {
    delete process.env['TOKENTRACKER_CONFIG_DIR']
  } else {
    process.env['TOKENTRACKER_CONFIG_DIR'] = originalConfigDir
  }
  resetSingletonForTesting()
  if (originalIndexDb === undefined) delete process.env['TOKENTRACKER_INDEX_DB']
  else process.env['TOKENTRACKER_INDEX_DB'] = originalIndexDb
  rmSync(configDir, { recursive: true, force: true })
  console.log = originalLog
  console.error = originalErr
  process.stderr.write = originalStderrWrite
  process.exitCode = originalExitCode
})

function makeProgram(): Command {
  // exitOverride prevents commander from calling process.exit during tests;
  // it throws a CommanderError instead, which we can catch.
  const program = new Command().exitOverride()
  registerTag(program)
  return program
}

describe('tag command (in-process)', () => {
  it('tag <sessionId> --add a,b persists tags to disk and exits 0', async () => {
    const program = makeProgram()
    await program.parseAsync(['node', 'tt', 'tag', 'sess-abc', '--add', 'refactor,bugfix'])
    expect(existsSync(getMetadataPath())).toBe(true)
    const parsed = JSON.parse(readFileSync(getMetadataPath(), 'utf8'))
    expect(parsed['sess-abc']).toBeDefined()
    expect(parsed['sess-abc'].tags.sort()).toEqual(['bugfix', 'refactor'])
    expect(process.exitCode).toBeFalsy()
  })

  it('tag <sessionId> --list prints tags', async () => {
    // Seed
    const seed = makeProgram()
    await seed.parseAsync(['node', 'tt', 'tag', 'sess-list', '--add', 'alpha,beta'])
    stdoutBuf = []
    // List
    const program = makeProgram()
    await program.parseAsync(['node', 'tt', 'tag', 'sess-list', '--list'])
    const out = stdoutBuf.join('\n')
    expect(out).toContain('alpha')
    expect(out).toContain('beta')
  })

  it('tag <sessionId> --remove tag removes only specified', async () => {
    const seed = makeProgram()
    await seed.parseAsync(['node', 'tt', 'tag', 'sess-rm', '--add', 'a,b,c'])
    const remove = makeProgram()
    await remove.parseAsync(['node', 'tt', 'tag', 'sess-rm', '--remove', 'b'])
    const parsed = JSON.parse(readFileSync(getMetadataPath(), 'utf8'))
    expect(parsed['sess-rm'].tags.sort()).toEqual(['a', 'c'])
  })

  it('normalizes tag input (uppercase + whitespace)', async () => {
    const program = makeProgram()
    await program.parseAsync(['node', 'tt', 'tag', 'sess-norm', '--add', 'ABC '])
    const parsed = JSON.parse(readFileSync(getMetadataPath(), 'utf8'))
    expect(parsed['sess-norm'].tags).toEqual(['abc'])
  })

  it('rejects tag > 32 chars with stderr error and skips it', async () => {
    const program = makeProgram()
    const tooLong = 'x'.repeat(33)
    // Mix: one valid + one too long. The valid one should still land; the
    // long one should be reported on stderr.
    await program.parseAsync(['node', 'tt', 'tag', 'sess-long', '--add', `${tooLong},ok`])
    const parsed = JSON.parse(readFileSync(getMetadataPath(), 'utf8'))
    expect(parsed['sess-long'].tags).toContain('ok')
    expect(parsed['sess-long'].tags).not.toContain(tooLong.toLowerCase())
    const err = stderrBuf.join('\n')
    expect(err).toContain('tag must be 1-32 chars')
  })

  it('rejects all-too-long batch with non-zero exit', async () => {
    const program = makeProgram()
    const tooLong = 'x'.repeat(33)
    const tooLong2 = 'y'.repeat(50)
    await program.parseAsync(['node', 'tt', 'tag', 'sess-all-bad', '--add', `${tooLong},${tooLong2}`])
    expect(process.exitCode).toBe(1)
    const err = stderrBuf.join('\n')
    expect(err).toContain('tag must be 1-32 chars')
  })

  it('--note "..." sets a note', async () => {
    const program = makeProgram()
    await program.parseAsync(['node', 'tt', 'tag', 'sess-note', '--note', 'hello world'])
    const parsed = JSON.parse(readFileSync(getMetadataPath(), 'utf8'))
    expect(parsed['sess-note'].note).toBe('hello world')
  })

  it('missing sessionId arg → exit 1 with helpful message', async () => {
    const program = makeProgram()
    let caught: Error | null = null
    try {
      await program.parseAsync(['node', 'tt', 'tag'])
    } catch (e) {
      caught = e as Error
    }
    // commander throws CommanderError on missing required arg under exitOverride
    expect(caught).toBeTruthy()
  })

  it('--list with no metadata prints "no tags"-style message', async () => {
    const program = makeProgram()
    await program.parseAsync(['node', 'tt', 'tag', 'sess-empty', '--list'])
    const out = stdoutBuf.join('\n')
    // Should print a helpful message about no metadata; we accept any
    // wording that includes the session id.
    expect(out).toContain('sess-empty')
  })

  it('summary output includes sorted lowercase tags', async () => {
    const program = makeProgram()
    await program.parseAsync(['node', 'tt', 'tag', 'sess-fmt', '--add', 'Refactor,bugfix'])
    const out = stdoutBuf.join('\n')
    // Tags should be printed lowercased + sorted.
    expect(out).toMatch(/sess-fmt.*bugfix.*refactor/s)
  })

  it('the help text says where the sessions file lives: under TOKENTRACKER_CONFIG_DIR when set', () => {
    const program = makeProgram()
    const tag = program.commands.find((c) => c.name() === 'tag')!
    expect(tag.description()).toContain('TOKENTRACKER_CONFIG_DIR')
    expect(tag.description()).toContain('sessions.json')
  })
})
