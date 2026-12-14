import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { openDb, migrate, getDb, resetSingletonForTesting, defaultIndexDbPath } from './db.js'
import { ingestEvent } from './ingest.js'
import { queryEvents } from './query.js'
import type { TimelineEvent } from '../types.js'

let root: string
let dbPath: string
const ORIG_INDEX_DB = process.env['TOKENTRACKER_INDEX_DB']

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fix-suite-'))
  dbPath = join(root, 'index.sqlite')
  process.env['TOKENTRACKER_INDEX_DB'] = dbPath
  resetSingletonForTesting()
})

afterEach(() => {
  resetSingletonForTesting()
  if (ORIG_INDEX_DB === undefined) delete process.env['TOKENTRACKER_INDEX_DB']
  else process.env['TOKENTRACKER_INDEX_DB'] = ORIG_INDEX_DB
  rmSync(root, { recursive: true, force: true })
})

const sample = (overrides: Partial<TimelineEvent> = {}): TimelineEvent => ({
  ts: '2026-04-27T12:00:00.000Z',
  sessionId: 'sess-1',
  projectId: '-Users-foo',
  cwd: '/Users/foo',
  hookType: 'PreToolUse',
  toolName: 'Read',
  toolInput: '{"file_path":"/etc/hosts"}',
  toolUseId: 'tu-1',
  ...overrides,
})

// FIX-3: Prepared statement caching — ingestEvent must reuse the prepared
// statement across calls.
describe('FIX-3: prepared statement caching in ingestEvent', () => {
  it('reuses the same prepared statement across many ingestEvent calls', () => {
    const db = openDb(dbPath)
    const realPrepare = db.prepare.bind(db)
    const spy = vi.fn((sql: string) => realPrepare(sql))
    db.prepare = spy as typeof db.prepare

    for (let i = 0; i < 50; i++) {
      ingestEvent(sample({ ts: `2026-04-27T12:00:${String(i).padStart(2, '0')}.000Z`, toolUseId: `tu-${i}` }), db)
    }
    // Count prepare() calls that pass the INSERT sql. ingestEvent should
    // call prepare for INSERT exactly once (cached); other db.prepare calls
    // by other code paths are fine.
    const insertPrepares = spy.mock.calls.filter((c) => /INSERT\s+OR\s+IGNORE\s+INTO\s+events/i.test(String(c[0])))
    expect(insertPrepares.length, `expected INSERT to be prepared once and reused; got ${insertPrepares.length}`).toBe(1)
    // All 50 events made it in.
    const count = (realPrepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c
    expect(count).toBe(50)
    db.close()
  })
})

// FIX-4: errorsOnly tightening — must not match "trace: NotFoundError handled"
// or "No Error". Must match "Error: command not found".
describe('FIX-4: errorsOnly does not false-positive on substring "Error" inside other words', () => {
  it('matches outputs starting with "Error:" but not embedded "Error" substrings', () => {
    const db = openDb(dbPath)
    // Real error.
    ingestEvent(sample({
      ts: '2026-04-27T12:00:00.000Z',
      toolUseId: 'real-err',
      hookType: 'PostToolUse',
      toolOutput: 'Error: command not found',
    }), db)
    // False-positive: substring "Error" in middle of text.
    ingestEvent(sample({
      ts: '2026-04-27T12:00:01.000Z',
      toolUseId: 'fp-trace',
      hookType: 'PostToolUse',
      toolOutput: 'trace: NotFoundError handled gracefully, retrying...',
    }), db)
    // False-positive: "No Error" phrase.
    ingestEvent(sample({
      ts: '2026-04-27T12:00:02.000Z',
      toolUseId: 'fp-no-err',
      hookType: 'PostToolUse',
      toolOutput: 'No Error reported. All checks passed.',
    }), db)
    const errs = queryEvents({ errorsOnly: true }, db)
    const ids = errs.map(e => e.toolUseId).sort()
    expect(ids, 'errorsOnly should match only real "Error:..." prefix').toEqual(['real-err'])
    db.close()
  })
})

// FIX-5: indexAvailable() one-shot stderr warn — validates the per-process
// warning behavior even when no hot-path caller exists in Phase 01. The
// helper is still exported (as `_indexAvailable`) so future callers (Wave-2
// search/filter endpoints) inherit the warn-once contract.
describe('FIX-5: indexAvailable() warns once on stderr per-process', () => {
  it('warns to stderr exactly once across many calls when index is missing', async () => {
    // Use a path that genuinely cannot be opened (parent path is a file).
    const blocker = join(root, 'fix5-blocker')
    writeFileSync(blocker, 'not a dir')
    const reallyBad = join(blocker, 'index.sqlite')
    process.env['TOKENTRACKER_INDEX_DB'] = reallyBad
    resetSingletonForTesting()

    const stderrChunks: string[] = []
    const origWrite = process.stderr.write.bind(process.stderr)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.stderr.write = ((chunk: any, ...rest: unknown[]) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (origWrite as any)(chunk, ...rest)
    }) as typeof process.stderr.write
    try {
      // Re-import server module so the module-scope `warnedFallback` flag is
      // fresh per test (avoids cross-test contamination).
      vi.resetModules()
      const mod = await import('../../../src/timeline/server.js')
      // Call the exported probe 3 times — it must warn on the first failure
      // and stay quiet thereafter for the lifetime of this module instance.
      mod._indexAvailable()
      mod._indexAvailable()
      mod._indexAvailable()
    } finally {
      process.stderr.write = origWrite
    }
    const fallbackWarns = stderrChunks.filter(c => c.includes('SQLite index unavailable'))
    expect(fallbackWarns.length, `expected exactly 1 fallback stderr warn, got ${fallbackWarns.length}`).toBe(1)
  }, 15000)
})

// FIX-6: getDb() retry storm — should back off after a failed open.
describe('FIX-6: getDb() backs off after a failed open', () => {
  it('throws "backing off" without re-attempting open within the cooldown', async () => {
    const badPath = join(root, 'no', 'such', 'dir', 'still-bad.sqlite')
    process.env['TOKENTRACKER_INDEX_DB'] = badPath
    resetSingletonForTesting()
    // First call: real failure (mkdir of /no/such/dir under tmp will succeed
    // because mkdirSync is recursive — we need a path that genuinely fails).
    // Use a file as the directory parent.
    const blocker = join(root, 'blocker')
    writeFileSync(blocker, 'not a dir')
    const reallyBad = join(blocker, 'index.sqlite')
    process.env['TOKENTRACKER_INDEX_DB'] = reallyBad
    resetSingletonForTesting()
    // Re-import db module so its module-state is fresh.
    vi.resetModules()
    const mod = await import('../../../src/timeline/index/db.js')
    let firstErr: Error | null = null
    try { mod.getDb() } catch (e) { firstErr = e as Error }
    expect(firstErr, 'first getDb() should throw the underlying error').not.toBeNull()
    // Second call within cooldown should throw a "backing off" message — NOT
    // attempt openDb again.
    let secondErr: Error | null = null
    try { mod.getDb() } catch (e) { secondErr = e as Error }
    expect(secondErr, 'second getDb() should throw').not.toBeNull()
    expect(secondErr!.message, 'second error should mention backing off / recently failed')
      .toMatch(/back(ing)? off|recently failed/i)
  })
})

// FIX-8: migration upper-bound guard
describe('FIX-8: migrate() refuses a future user_version', () => {
  it('throws a clear error when the DB user_version exceeds MAX_KNOWN_VERSION', () => {
    // Open the DB once with the current schema, then bump user_version
    // beyond the highest known migration.
    const db = openDb(dbPath)
    db.exec('PRAGMA user_version = 99')
    expect(() => migrate(db)).toThrowError(/version 99|only supports up to|reindex/i)
    db.close()
  })
})

// FIX-2 + FIX-7 + FIX-9: reindex --full robustness via CLI
const CLI = join(process.cwd(), 'dist', 'cli.js')

// Run reindex --full and capture both stdout + stderr.
function runReindexFull(env: NodeJS.ProcessEnv): { stdout: string; stderr: string } {
  // execFileSync rejects non-zero exit; spawnSync gives both streams reliably.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { spawnSync } = require('child_process') as typeof import('child_process')
  const r = spawnSync('node', [CLI, 'reindex', '--full'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  return {
    stdout: r.stdout?.toString('utf8') ?? '',
    stderr: r.stderr?.toString('utf8') ?? '',
  }
}

describe('FIX-2 + FIX-7 + FIX-9: reindex --full robustness', () => {
  it.skipIf(!existsSync(CLI))(
    'FIX-7: emits stderr lines announcing index deletion and dashboard restart hint',
    () => {
      // Seed: create an index file first so unlink runs.
      const seedDb = openDb(dbPath)
      ingestEvent(sample(), seedDb)
      seedDb.close()
      const { stderr } = runReindexFull({
        ...process.env,
        TOKENTRACKER_INDEX_DB: dbPath,
        // Empty timeline + claude config so backfills find nothing.
        TOKENTRACKER_TIMELINE_DIR: join(root, 'no-events'),
        CLAUDE_CONFIG_DIR: join(root, 'no-claude'),
      })
      expect(stderr, 'reindex stderr should announce deletion + restart hint').toMatch(
        /index file deleted/i,
      )
      // Restart hint must mention dashboard somewhere — either order is fine.
      expect(stderr.toLowerCase()).toContain('dashboard')
      expect(stderr.toLowerCase()).toContain('restart')
    },
    30000,
  )

  it.skipIf(!existsSync(CLI))(
    'FIX-9: prints a per-source summary even when one source is empty/throws',
    () => {
      const { stdout, stderr } = runReindexFull({
        ...process.env,
        TOKENTRACKER_INDEX_DB: dbPath,
        TOKENTRACKER_TIMELINE_DIR: join(root, 'no-events-2'),
        CLAUDE_CONFIG_DIR: join(root, 'no-claude-2'),
      })
      const all = stdout + stderr
      // Per-source line for jsonl.
      expect(all, 'reindex must print a jsonl per-source summary').toMatch(
        /reindex jsonl:.*inserted=\d+.*skipped=\d+/i,
      )
      // Per-source line for synth.
      expect(all, 'reindex must print a synth per-source summary').toMatch(
        /reindex synth:.*inserted=\d+.*skipped=\d+/i,
      )
    },
    30000,
  )

  it.skipIf(!existsSync(CLI))(
    'FIX-2: works when index file does not exist (fresh install path)',
    () => {
      // No seed: index file never existed. Must not error on the unlink step
      // and must still rebuild successfully.
      expect(existsSync(dbPath)).toBe(false)
      const { stdout, stderr } = runReindexFull({
        ...process.env,
        TOKENTRACKER_INDEX_DB: dbPath,
        TOKENTRACKER_TIMELINE_DIR: join(root, 'no-events-3'),
        CLAUDE_CONFIG_DIR: join(root, 'no-claude-3'),
      })
      expect(stdout + stderr, 'reindex should still print a summary on a fresh install').toMatch(
        /reindex jsonl:|reindex synth:|reindex total/,
      )
    },
    30000,
  )
})

// Use the symbols above so unused-import / no-unused-var doesn't fire on
// code-paths the harness skips.
void readFileSync
void defaultIndexDbPath
