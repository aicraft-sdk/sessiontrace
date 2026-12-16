import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { WorklogDeps } from '../../worklog/deps.js'
import type { Probe } from '../../worklog/project-root.js'
import type { RecapExec } from '../../worklog/recap-cli.js'

// Shared test seam (plan Task 2.5/2.6): a full WorklogDeps built from fixtures.
// Every I/O location is injected, so no spec touches the real ~/.claude,
// Cursor DB, report log or caches.

export const FIXTURE_CLAUDE_DIR = resolve(__dirname, 'claude')

/** Treats /fx/proj-a and /fx/proj-b as git roots; nothing else is a repo. */
export const fixtureProbe: Probe = {
  stat: (p) => (p === '/fx/proj-a/.git' || p === '/fx/proj-b/.git' ? 'dir' : null),
  readFile: () => null,
}

export function fixtureNow(): number {
  return new Date(2026, 9, 1, 10, 0).getTime()
}

/** Every throwaway root fixtureDeps created (cache dir, absent Cursor paths, report log); specs allow-list and remove them. */
export const fixtureTmpRoots: string[] = []

/** Default recapExec of fixtureDeps: any call is a bug in the spec (`unexpected recap exec in test`). Counts its calls. */
export const unexpectedRecapCalls: string[] = []
export const unexpectedRecapExec: RecapExec = (file) => {
  unexpectedRecapCalls.push(file)
  throw new Error('unexpected recap exec in test')
}

export function fixtureDeps(overrides: Partial<WorklogDeps> = {}): WorklogDeps {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'tt-wl-cache-'))
  fixtureTmpRoots.push(tmpRoot)
  return {
    claudeDir: FIXTURE_CLAUDE_DIR,
    cacheDir: tmpRoot,
    home: '/fx-home',
    tmpDirs: [],
    excludePaths: [],
    // Never the real Cursor DB: non-existent paths under a throwaway dir unless a spec injects fixtures.
    cursorStateDb: join(tmpRoot, 'no-cursor', 'state.vscdb'),
    cursorTrackingDb: join(tmpRoot, 'no-cursor', 'ai-code-tracking.db'),
    cursorBaseDir: join(tmpRoot, 'no-cursor'),
    reportLogFile: join(tmpRoot, 'events.jsonl'),
    // No recap CLI by default, and an executor that fails loudly: a spec that does not opt in must never spawn one.
    recapCli: null,
    recapExec: unexpectedRecapExec,
    recapCwd: join(tmpRoot, 'worklog-recap-cwd'),
    now: fixtureNow,
    probe: fixtureProbe,
    ...overrides,
  }
}

/**
 * Every env var that redirects a provider, timeline or ledger data path (derived
 * from process.env reads in non-spec sources under src/providers, src/timeline,
 * src/usage-ledger.ts). Specs that import server.js must isolate all of them, or
 * a developer's own override silently points the run at real data.
 */
export const DATA_PATH_ENV_KEYS = [
  'CODEX_HOME',
  'XDG_DATA_HOME',
  'TOKENTRACKER_INDEX_DB',
  'TOKENTRACKER_TIMELINE_DIR',
  'SESSIONTRACE_INDEX_DB',
  'SESSIONTRACE_TIMELINE_DIR',
  'AICRAFT_USAGE_LOG',
] as const

/** Points every DATA_PATH_ENV_KEYS entry at a fresh empty location from `mkTmp`. Call before importing server.js. */
export function isolateDataPathEnv(mkTmp: (prefix: string) => string): void {
  process.env['CODEX_HOME'] = mkTmp('tt-wl-codex-')
  process.env['XDG_DATA_HOME'] = mkTmp('tt-wl-xdg-')
  process.env['TOKENTRACKER_INDEX_DB'] = join(mkTmp('tt-wl-index-'), 'index.sqlite')
  process.env['TOKENTRACKER_TIMELINE_DIR'] = mkTmp('tt-wl-timeline-')
  // The new names win over the old ones (env-names.ts): point them at the same places.
  process.env['SESSIONTRACE_INDEX_DB'] = process.env['TOKENTRACKER_INDEX_DB']
  process.env['SESSIONTRACE_TIMELINE_DIR'] = process.env['TOKENTRACKER_TIMELINE_DIR']
  process.env['AICRAFT_USAGE_LOG'] = join(mkTmp('tt-wl-usage-'), 'usage.jsonl')
}
