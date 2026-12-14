import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// FIX-A + FIX-B + regression for src/commands/reindex.ts.
//
// FIX-A: when the DROP-TABLE fallback (used after unlinkSync fails) itself
// fails — either because openDb returns an unusable handle or because exec/
// migrate throws — the command must:
//   - write a clear stderr line that includes the index path
//   - set process.exitCode = 1
//   - NOT call process.exit (so commander finishes flushing)
//
// FIX-B: when one of the per-source backfills throws (the existing FIX-9
// catch records r.error), the command must:
//   - keep printing the per-source summary lines and the total summary
//   - set process.exitCode = 1 after the loop if any source had an error
//   - NOT call process.exit
//
// Regression: when both backfills succeed and the --full path is not used,
// process.exitCode must remain 0 — i.e. we must not unconditionally set it.

let root: string
let dbPath: string
const ORIG_INDEX_DB = process.env['TOKENTRACKER_INDEX_DB']
const ORIG_TIMELINE_DIR = process.env['TOKENTRACKER_TIMELINE_DIR']
const ORIG_CLAUDE_CONFIG = process.env['CLAUDE_CONFIG_DIR']

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'reindex-fix2-'))
  dbPath = join(root, 'index.sqlite')
  process.env['TOKENTRACKER_INDEX_DB'] = dbPath
  // Point both backfill sources at empty dirs so synth + jsonl are no-ops
  // by default (overridden per-test for the failure cases).
  process.env['TOKENTRACKER_TIMELINE_DIR'] = join(root, 'no-events')
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'no-claude')
})

afterEach(() => {
  if (ORIG_INDEX_DB === undefined) delete process.env['TOKENTRACKER_INDEX_DB']
  else process.env['TOKENTRACKER_INDEX_DB'] = ORIG_INDEX_DB
  if (ORIG_TIMELINE_DIR === undefined) delete process.env['TOKENTRACKER_TIMELINE_DIR']
  else process.env['TOKENTRACKER_TIMELINE_DIR'] = ORIG_TIMELINE_DIR
  if (ORIG_CLAUDE_CONFIG === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = ORIG_CLAUDE_CONFIG
  // Restore exitCode so test pollution doesn't leak between tests.
  process.exitCode = 0
  rmSync(root, { recursive: true, force: true })
  vi.resetModules()
  vi.doUnmock('../../../src/timeline/index/db.js')
  vi.doUnmock('../../../src/timeline/index/ingest.js')
})

// Helper: capture process.stderr.write output for the duration of `fn`.
async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = []
  const orig = process.stderr.write.bind(process.stderr)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  process.stderr.write = ((chunk: any, ...rest: unknown[]) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (orig as any)(chunk, ...rest)
  }) as typeof process.stderr.write
  try {
    await fn()
  } finally {
    process.stderr.write = orig
  }
  return chunks.join('')
}

// Helper: capture console.log calls (vitest may route them through Console
// rather than process.stdout.write, so spy on the method directly).
async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = []
  const origLog = console.log
  console.log = ((...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n')
  }) as typeof console.log
  try {
    await fn()
  } finally {
    console.log = origLog
  }
  return lines.join('')
}

describe('FIX-A: DROP-fallback exec/migrate failure is wrapped', () => {
  it('on fallback failure, writes stderr error with path and sets process.exitCode=1 (no process.exit)', async () => {
    // Arrange: index path doesn't exist, so the unlinkSync block is skipped
    // and we fall straight into the fallback. Mock openDb to return a broken
    // handle whose exec() throws — simulating a corrupted index, EACCES on
    // exec, etc.
    vi.resetModules()
    vi.doMock('../../../src/timeline/index/db.js', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../../../src/timeline/index/db.js')>()
      const fakeDb = {
        exec: () => { throw new Error('boom: simulated DROP TABLE failure') },
        prepare: () => ({
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => ({}),
          all: () => [],
        }),
        close: () => { /* no-op */ },
      }
      return {
        ...orig,
        // Both openDb (fallback path) and getDb (post-fallback path) return
        // the broken handle so the command run can complete past the wrap
        // without throwing again — letting us observe the final exitCode.
        openDb: () => fakeDb,
        getDb: () => fakeDb,
      }
    })

    // Set exitCode to 0 so we can detect the new fix flipping it to 1.
    process.exitCode = 0

    const { register } = await import('../../../src/commands/reindex.js')
    const { Command } = await import('commander')
    const program = new Command()
    register(program)

    const stderr = await captureStderr(async () => {
      // Suppress total-summary stdout to keep test output clean.
      await captureStdout(async () => {
        await program.parseAsync(['node', 'test', 'reindex', '--full'])
      })
    })

    // Assert: stderr describes the fallback failure and includes the path.
    expect(stderr, 'stderr should announce DROP TABLE fallback failure').toMatch(
      /DROP TABLE fallback failed/i,
    )
    expect(stderr, 'stderr should mention the index path so the operator can manually delete it').toContain(dbPath)
    // Assert: exitCode flipped to 1.
    expect(process.exitCode, 'process.exitCode should be 1 when fallback failed').toBe(1)
  })
})

describe('FIX-B: per-source backfill failure flips exitCode but keeps summary', () => {
  it('one backfill throws → per-source FAILED line + total summary still printed; exitCode=1', async () => {
    vi.resetModules()
    // Mock the ingest module so backfillFromSynth throws but
    // backfillFromJsonl reports a clean (zero-event) result.
    vi.doMock('../../../src/timeline/index/ingest.js', () => {
      return {
        backfillFromJsonl: async () => ({ inserted: 0, skipped: 0, durationMs: 1 }),
        backfillFromSynth: async () => {
          throw new Error('synth blew up')
        },
      }
    })
    // Mock the db module so getDb / openDb don't actually touch disk.
    vi.doMock('../../../src/timeline/index/db.js', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../../../src/timeline/index/db.js')>()
      const fakeDb = {
        exec: () => { /* no-op */ },
        prepare: () => ({ run: () => ({ changes: 0, lastInsertRowid: 0 }), get: () => ({}), all: () => [] }),
        close: () => { /* no-op */ },
      }
      return {
        ...orig,
        openDb: () => fakeDb,
        getDb: () => fakeDb,
      }
    })

    process.exitCode = 0

    const { register } = await import('../../../src/commands/reindex.js')
    const { Command } = await import('commander')
    const program = new Command()
    register(program)

    let stdout = ''
    const stderr = await captureStderr(async () => {
      stdout = await captureStdout(async () => {
        await program.parseAsync(['node', 'test', 'reindex'])
      })
    })

    // Per-source FAILED line printed (FIX-9 contract preserved).
    expect(stderr, 'per-source FAILED line should still print on backfill throw').toMatch(
      /reindex synth: FAILED \(synth blew up\)/,
    )
    // Total summary still printed (FIX-9 contract preserved — don't gate it).
    expect(stdout, 'total summary line should still print on partial failure').toMatch(
      /reindex total: inserted=\d+ skipped=\d+ duration=\d+ms/,
    )
    // FIX-B: exitCode=1 because some backfill recorded an error.
    expect(process.exitCode, 'process.exitCode should be 1 when any backfill errored').toBe(1)
  })
})

describe('Regression: clean run leaves exitCode at 0', () => {
  it('both backfills succeed (no --full) → exitCode stays 0', async () => {
    vi.resetModules()
    vi.doMock('../../../src/timeline/index/ingest.js', () => {
      return {
        backfillFromJsonl: async () => ({ inserted: 0, skipped: 0, durationMs: 1 }),
        backfillFromSynth: async () => ({ inserted: 0, skipped: 0, durationMs: 1 }),
      }
    })
    vi.doMock('../../../src/timeline/index/db.js', async (importOriginal) => {
      const orig = await importOriginal<typeof import('../../../src/timeline/index/db.js')>()
      const fakeDb = {
        exec: () => { /* no-op */ },
        prepare: () => ({ run: () => ({ changes: 0, lastInsertRowid: 0 }), get: () => ({}), all: () => [] }),
        close: () => { /* no-op */ },
      }
      return {
        ...orig,
        openDb: () => fakeDb,
        getDb: () => fakeDb,
      }
    })

    // Pre-set exitCode to 0 explicitly — we want to confirm the command does
    // NOT flip it to 1 on the happy path.
    process.exitCode = 0

    const { register } = await import('../../../src/commands/reindex.js')
    const { Command } = await import('commander')
    const program = new Command()
    register(program)

    await captureStderr(async () => {
      await captureStdout(async () => {
        await program.parseAsync(['node', 'test', 'reindex'])
      })
    })

    expect(process.exitCode, 'happy path must not set exitCode=1').toBe(0)
  })
})

// Keep the imports above tree-shaker-honest.
void mkdirSync
