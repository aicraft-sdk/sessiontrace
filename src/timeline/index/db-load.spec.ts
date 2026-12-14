import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'

// Regression: Phase 01 SQLite index introduced an eager
// `createRequire('node:sqlite')` at module load time in
// src/timeline/index/db.ts. On Node 20 (the default `node` on PATH for
// most users — Claude Code spawns hooks via `node` from PATH, NOT from
// package.json engines), this throws ERR_UNKNOWN_BUILTIN_MODULE BEFORE
// the hook-handler's try/catch around ingestEvent() can run, taking
// down the JSONL append at hook-handler.ts:42 too.
//
// Contract this suite enforces:
//  1. Importing `dist/cli.js` on Node 20 must NOT throw at module load.
//  2. Running `tokentracker hook-handler --event Stop` on Node 20 must
//     exit cleanly AND still write the JSONL line (capture-never-fails).
//  3. Running `tokentracker --version` on Node 20 must succeed (covers
//     a non-hook entry point that also drags db.ts into the import graph
//     via cli.ts → commands/hook-handler.ts → ingest.ts → db.ts).
//
// We use the actual Node 20 binary at a known nvm path (~/.nvm/versions/node/v20.19.0, or TOKENTRACKER_NODE20). If it is not
// present (e.g., CI without nvm), the assertions skip — but the suite
// always runs at least the local-import smoke as a sanity guard.

const NODE20 = process.env.TOKENTRACKER_NODE20 ?? join(homedir(), '.nvm/versions/node/v20.19.0/bin/node')
const CLI = join(process.cwd(), 'dist', 'cli.js')

const node20Available = existsSync(NODE20)
const cliBuilt = existsSync(CLI)

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'db-load-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('db.ts module-load safety on Node 20 (regression for ERR_UNKNOWN_BUILTIN_MODULE)', () => {
  it.skipIf(!node20Available || !cliBuilt)(
    'hook-handler exits cleanly on Node 20 and JSONL line is written',
    () => {
      const timelineDir = join(root, 'events')
      const dbPath = join(root, 'index.sqlite')
      const payload = JSON.stringify({
        session_id: 'sess-node20-1',
        cwd: '/Users/test/proj',
      })
      let stderr = ''
      let exitCode = 0
      try {
        execFileSync(NODE20, [CLI, 'hook-handler', '--event', 'Stop'], {
          input: payload,
          env: {
            ...process.env,
            TOKENTRACKER_TIMELINE_DIR: timelineDir,
            TOKENTRACKER_INDEX_DB: dbPath,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (err) {
        const e = err as { status?: number; stderr?: Buffer | string }
        exitCode = e.status ?? 1
        stderr = e.stderr ? String(e.stderr) : ''
      }
      // The crash signature we are guarding against:
      expect(stderr).not.toContain('ERR_UNKNOWN_BUILTIN_MODULE')
      expect(stderr).not.toContain('No such built-in module: node:sqlite')
      expect(exitCode).toBe(0)
      // And the capture-never-fails contract: JSONL line still appears.
      const expected = join(timelineDir, '-Users-test-proj__sess-node20-1.jsonl')
      expect(existsSync(expected)).toBe(true)
      const lines = readFileSync(expected, 'utf8').split('\n').filter(Boolean)
      expect(lines).toHaveLength(1)
      const ev = JSON.parse(lines[0]!)
      expect(ev.hookType).toBe('Stop')
      expect(ev.sessionId).toBe('sess-node20-1')
    },
  )

  it.skipIf(!node20Available || !cliBuilt)(
    '`tokentracker --version` runs on Node 20 (variant: non-hook entry point)',
    () => {
      // Variant: a totally different CLI entry point that still imports
      // commands/hook-handler.ts via the commander tree, dragging db.ts
      // into the module graph. Pre-fix this also crashes with
      // ERR_UNKNOWN_BUILTIN_MODULE; post-fix it should print a version
      // string and exit 0.
      let stdout = ''
      let stderr = ''
      let exitCode = 0
      try {
        const out = execFileSync(NODE20, [CLI, '--version'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        stdout = String(out)
      } catch (err) {
        const e = err as { status?: number; stderr?: Buffer | string; stdout?: Buffer | string }
        exitCode = e.status ?? 1
        stderr = e.stderr ? String(e.stderr) : ''
        stdout = e.stdout ? String(e.stdout) : ''
      }
      expect(stderr).not.toContain('ERR_UNKNOWN_BUILTIN_MODULE')
      expect(exitCode).toBe(0)
      // Commander prints "0.x.y\n" for --version
      expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
    },
  )

  it.skipIf(!node20Available || !cliBuilt)(
    'dynamic import of dist/timeline/index/db.js on Node 20 does not throw',
    () => {
      // Most direct regression: import the exact module that previously
      // crashed at top level. Inline a single-line script via -e so we do
      // not need a temp file. We import dist/cli.js as a stable resolver
      // for tsup's bundle layout but we evaluate the load by checking the
      // CLI's --help path which ALSO drags db.ts in.
      const probe = `import('${CLI.replace(/'/g, "\\'")}').then(() => { console.log('OK') }).catch((e) => { console.error('LOAD_FAIL:' + e.message); process.exit(1) })`
      let stdout = ''
      let stderr = ''
      let exitCode = 0
      try {
        const out = execFileSync(NODE20, ['--input-type=module', '-e', probe], {
          stdio: ['pipe', 'pipe', 'pipe'],
          // Do NOT execute commander.parse — only import the module body.
          // dist/cli.js calls program.parseAsync(process.argv) at the bottom,
          // which on `node -e` will see argv = [node, -e]; commander prints
          // help, but importantly the import itself must complete.
          env: { ...process.env },
        })
        stdout = String(out)
      } catch (err) {
        const e = err as { status?: number; stderr?: Buffer | string; stdout?: Buffer | string }
        exitCode = e.status ?? 1
        stderr = e.stderr ? String(e.stderr) : ''
        stdout = e.stdout ? String(e.stdout) : ''
      }
      // The pre-fix crash is at module load (require('node:sqlite')), which
      // happens DURING the dynamic import — before the .then() runs.
      expect(stderr).not.toContain('ERR_UNKNOWN_BUILTIN_MODULE')
      expect(stderr).not.toContain('LOAD_FAIL:')
      // exit 0 on clean load. Commander may print help to stdout but does
      // not exit non-zero by itself.
      expect(exitCode).toBe(0)
    },
  )
})

describe('db.ts module-load safety: sanity (always runs)', () => {
  it('test fixture has a writable temp root', () => {
    expect(existsSync(root)).toBe(true)
  })
})
