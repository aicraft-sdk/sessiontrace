import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../__fixtures__/home-scan.js'

// Guard against re-introducing the load-everything pattern (the serve OOM root cause): readEvents() and
// synthesizeClaudeTimeline() hold a whole multi-GB history in memory. Only the files below may call them.
// Every other reader goes through SessionScanner (session-scan.ts), the streaming helpers or the bounded
// loaders (dashboard/timeline-loader.ts, live-sessions.ts createLivenessReader).

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Frozen. Adding a caller here needs a documented reason, not a drive-by edit. */
export const ALLOWED_CALLERS: Record<string, string> = {
  'timeline/store.ts': 'defines readEvents',
  'timeline/synthesize.ts': 'defines synthesizeClaudeTimeline',
  'timeline/index/ingest.ts': 'reindex: known unbounded gap (runs the two loads sequentially), documented in the README',
}

// Any bare occurrence (import, alias, reference, ?.(), .call, re-export, dynamic import), not just `name(`.
const CALL = /\b(?:readEvents|synthesizeClaudeTimeline)\b/

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== '__fixtures__' && e.name !== 'node_modules') sourceFiles(p, out); continue }
    if (!/\.(ts|tsx)$/.test(e.name)) continue
    if (/\.(spec|test)\.tsx?$/.test(e.name)) continue
    out.push(p)
  }
  return out
}

export function offenders(files: Array<{ rel: string; text: string }>): string[] {
  return files
    .filter((f) => !(f.rel in ALLOWED_CALLERS) && CALL.test(stripComments(f.text)))
    .map((f) => f.rel)
}

describe('no new load-everything callers', () => {
  it('only the frozen allowlist calls readEvents( or synthesizeClaudeTimeline(', () => {
    const files = sourceFiles(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }))
    expect(files.length).toBeGreaterThan(50) // the walk found the source tree
    expect(offenders(files)).toEqual([])
  })

  it('flags a new caller, ignores comments and longer identifiers', () => {
    expect(offenders([{ rel: 'x.ts', text: 'const e = await readEvents()' }])).toEqual(['x.ts'])
    expect(offenders([{ rel: 'x.ts', text: 'await synthesizeClaudeTimeline ( )' }])).toEqual(['x.ts'])
    expect(offenders([{ rel: 'x.ts', text: '// readEvents() was retired\n/* synthesizeClaudeTimeline() */ const a = 1' }])).toEqual([])
    expect(offenders([{ rel: 'x.ts', text: 'await readEventsSince()' }])).toEqual([])
    expect(offenders([{ rel: 'timeline/index/ingest.ts', text: 'await readEvents(root)' }])).toEqual([])
  })

  it('flags every bypass form of the bare identifiers', () => {
    const forms = [
      "import { readEvents as re } from './store.js'",
      'const f = readEvents',
      'p.then(readEvents)',
      'readEvents?.()',
      'readEvents.call(null, root)',
      "export { readEvents } from './store.js'",
      "const { synthesizeClaudeTimeline: s } = await import('./synthesize.js')",
      'const { readEvents } = await import("./store.js")',
    ]
    for (const text of forms) expect(offenders([{ rel: 'x.ts', text }]), text).toEqual(['x.ts'])
  })

  it('the allowlist stays frozen at its documented size', () => {
    expect(Object.keys(ALLOWED_CALLERS).sort()).toEqual([
      'timeline/index/ingest.ts', 'timeline/store.ts', 'timeline/synthesize.ts',
    ])
  })
})
