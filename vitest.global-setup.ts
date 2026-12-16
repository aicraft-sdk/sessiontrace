import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

// Leak guard for the whole suite. Every spec worker starts with HOME pointing at an EMPTY temp directory (the decoy).
// A spec that does not isolate HOME itself and touches a default location (~/.cache/tokentracker, ~/.config,
// ~/.claude/state/...) therefore writes into the decoy instead of the developer's real home, and the teardown below
// fails the run, naming the files. Specs that set their own HOME (almost all of them) are unaffected.
const created: string[] = []

function listFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      const inner = listFiles(p)
      // An empty directory is a leak too (a mkdir under HOME): report it as the directory itself.
      out.push(...(inner.length > 0 ? inner : [`${p}/`]))
    } else out.push(p)
  }
  return out
}

export function setup(): () => void {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tt-vitest-decoy-home-')))
  created.push(home)
  process.env['HOME'] = home
  // Specs isolate data paths through the old TOKENTRACKER_* names; a SESSIONTRACE_* twin from the developer's shell
  // would win over them (see src/env-names.ts) and point the run at real data. Start every worker without any.
  for (const key of Object.keys(process.env)) if (key.startsWith('SESSIONTRACE_')) delete process.env[key]
  return () => {
    const leaked = listFiles(home).map((p) => relative(home, p))
    for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true })
    if (leaked.length > 0) {
      throw new Error(`specs leaked into the decoy HOME (a spec touches a default location without isolating HOME):\n${leaked.slice(0, 30).join('\n')}${leaked.length > 30 ? `\n... and ${leaked.length - 30} more` : ''}`)
    }
  }
}
