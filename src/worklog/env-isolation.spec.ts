import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DATA_PATH_ENV_KEYS } from '../__fixtures__/worklog/fixture-deps.js'
import { scanHome, stripComments } from '../__fixtures__/home-scan.js'

// Guard for the P2 test-isolation lesson: any spec that loads server.js must
// redirect EVERY env var that can point a reachable source at real user data.
// This walks the static import graph from the server entry and lists every
// process.env read in non-spec source it can reach. A new variable fails here
// until it is either added to DATA_PATH_ENV_KEYS (isolateDataPathEnv) or
// classified below with a reason.

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(SRC, 'timeline', 'server.ts')

/** Variables that do not select a data location, or that the server specs isolate by hand (HOME and friends). */
const CLASSIFIED: Record<string, string> = {
  HOME: 'isolated per spec (homedir() follows it)',
  USERPROFILE: 'Windows home, same role as HOME',
  CLAUDE_CONFIG_DIR: 'isolated per spec in the worklog and server specs',
  TOKENTRACKER_CACHE_DIR: 'read only in paths.ts; isolated per spec in the worklog and server specs',
  TOKENTRACKER_CONFIG_DIR: 'read only in paths.ts; isolated per spec in the worklog and server specs',
  TOKENTRACKER_WORKLOG_FILE: 'isolated per spec in the worklog and server specs',
  TOKENTRACKER_RECAP_CLI: 'set to off per spec in the worklog and server specs; deps.ts hands process.env to detectRecapCli, which only reads this key and PATH',
  PATH: 'recap CLI detection stats executables on it (no spawn); no spec spawns a recap CLI (fixtureDeps recapExec throws)',
  TOKENTRACKER_LOG_SOURCE: 'only a label default for the log command, not a path',
  TOKENTRACKER_CRAFTFLOW_ROOTS: 'scan roots of the Craftflow view; route specs set it to the fixture tree (buildCraftflowFixtureTree)',
  TOKENTRACKER_CRAFTFLOW_EXCLUDE: 'exclude list of the Craftflow view; route specs delete it in beforeAll and restore it in afterAll',
  TOKENTRACKER_WORKLOG_BUDGET_MS: 'a time limit in milliseconds (diagnostics seam), no data location',
  TZ: 'time zone, no data location',
  NODE_ENV: 'mode flag, no data location',
  FORCE_COLOR: 'terminal color flag',
  NO_COLOR: 'terminal color flag',
  CI: 'mode flag',
  DEBUG: 'logging flag',
  TOKENTRACKER_VERBOSE: 'logging flag (fs-utils, timeline/index/query)',
  TOKENTRACKER_PRICING_REFRESH: 'on/off flag for the opt-in daily price download (models.ts), no data location; specs that download stub fetch',
  TOKENTRACKER_READ_PROJECT_FOLDERS: 'on/off flag for looking inside project folders (project-folders.ts), no data location; specs that need .git probing set it',
  BASH_MAX_OUTPUT_LENGTH: 'output length limit read by optimize/waste, no data location',
  APPDATA: 'Windows only, no spec runs there',
  LOCALAPPDATA: 'Windows only, no spec runs there',
}
// Each TOKENTRACKER_ variable is read under its new SESSIONTRACE_ name first, for the same purpose. vitest.global-setup.ts
// clears every SESSIONTRACE_ variable, so the specs' TOKENTRACKER_ isolation is what applies.
for (const [k, why] of Object.entries(CLASSIFIED)) if (k.startsWith('TOKENTRACKER_')) CLASSIFIED[`SESSIONTRACE_${k.slice(13)}`] = why

/** Relative imports of a file; `staticOnly` skips dynamic `import('...')` calls (loaded lazily, after a spec's env isolation). */
function importsOf(file: string, staticOnly = false): string[] {
  let text = readFileSync(file, 'utf8')
  // Type-only imports are erased at compile time and load nothing.
  if (staticOnly) text = text.replace(/(?:import|export)\s+type\s[^;]*?from\s*['"][^'"]+['"]/g, '')
  const out: string[] = []
  const re = staticOnly ? /(?:from|import)\s*['"](\.{1,2}\/[^'"]+)['"]/g : /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g
  for (const m of text.matchAll(re)) {
    const target = resolve(dirname(file), m[1]!.replace(/\.js$/, '.ts'))
    if (existsSync(target)) out.push(target)
  }
  return out
}

function reachable(entry: string, staticOnly = false): string[] {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length) {
    const f = queue.pop()!
    if (seen.has(f) || f.endsWith('.spec.ts')) continue
    seen.add(f)
    queue.push(...importsOf(f, staticOnly))
  }
  return [...seen].sort()
}

function envReads(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  const names = new Set<string>()
  for (const m of text.matchAll(/process\.env(?:\[\s*['"]([A-Z0-9_]+)['"]\s*\]|\.([A-Z0-9_]+))/g)) names.add(m[1] ?? m[2]!)
  // readEnv('X') / envValue('X') with no env argument read process.env SESSIONTRACE_X, then TOKENTRACKER_X (env-names.ts).
  for (const m of text.matchAll(/\b(?:readEnv|envValue)\(\s*['"]([A-Z0-9_]+)['"]\s*\)/g)) {
    names.add(`SESSIONTRACE_${m[1]}`)
    names.add(`TOKENTRACKER_${m[1]}`)
  }
  return [...names]
}

describe('env isolation inventory', () => {
  const files = reachable(ENTRY)
  const byVar = new Map<string, string[]>()
  for (const f of files) for (const v of envReads(f)) byVar.set(v, [...(byVar.get(v) ?? []), f.slice(SRC.length + 1)])

  it('the walk reaches the worklog modules', () => {
    const rel = files.map((f) => f.slice(SRC.length + 1))
    expect(rel).toContain(join('worklog', 'service.ts'))
    expect(rel).toContain(join('worklog', 'service-sources.ts'))
    expect(rel).toContain(join('providers', 'claude.ts'))
  })

  it('every process.env read reachable from server.ts is isolated or classified', () => {
    const covered = new Set<string>([...DATA_PATH_ENV_KEYS, ...Object.keys(CLASSIFIED)])
    const unknown = [...byVar.entries()].filter(([v]) => !covered.has(v)).map(([v, where]) => `${v} (read in ${where.join(', ')})`)
    expect(unknown).toEqual([])
  })

  it('only worklog/deps.ts reads process.env inside src/worklog', () => {
    const readers = files.filter((f) => f.includes(`${join('src', 'worklog')}`) || f.includes('/worklog/')).filter((f) => envReads(f).length > 0).map((f) => f.slice(SRC.length + 1))
    expect(readers).toEqual([join('worklog', 'deps.ts')])
  })

  it('only craftflow-metrics/deps.ts reads process.env inside src/craftflow-metrics, and the walk reaches the Craftflow modules', () => {
    const rel = files.map((f) => f.slice(SRC.length + 1))
    expect(rel).toContain(join('craftflow-metrics', 'collector.ts'))
    expect(rel).toContain(join('timeline', 'server-craftflow.ts'))
    const readers = files.filter((f) => f.includes('/craftflow-metrics/')).filter((f) => envReads(f).length > 0).map((f) => f.slice(SRC.length + 1))
    expect(readers).toEqual([join('craftflow-metrics', 'deps.ts')])
  })

  it.each([join('timeline', 'server-worklog.ts'), join('timeline', 'server-craftflow.ts'), join('worklog', 'service.ts')])(
    '%s does not statically reach any provider module (providers capture homedir() at import)',
    (entry) => {
      // Specs import these files at the top of the file, before env isolation in beforeAll.
      // A static path to a provider would load it with the developer's real HOME and defeat HOME isolation.
      const staticReach = reachable(join(SRC, entry), true).map((f) => f.slice(SRC.length + 1))
      // cursor-markers.ts is two string constants: no imports, no module state.
      expect(staticReach.filter((f) => (f.startsWith('providers/') && f !== 'providers/cursor-markers.ts') || f === 'models.ts')).toEqual([])
    },
  )

  it('no spec injects the real recap executor (nodeRecapExec) into a service: no spec spawns a recap CLI', () => {
    const specs: string[] = []
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.name.endsWith('.spec.ts')) specs.push(p)
      }
    }
    walk(SRC)
    expect(specs.length).toBeGreaterThan(100)
    expect(specs.filter((f) => /recapExec\s*[:=]\s*nodeRecapExec/.test(readFileSync(f, 'utf8')) && !f.endsWith('env-isolation.spec.ts')).map((f) => f.slice(SRC.length + 1))).toEqual([])
  })
})

/** Every .ts/.tsx file under src (relative path -> raw text) whose relative path satisfies `keep`. */
function srcFiles(keep: (rel: string) => boolean): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.tsx?$/.test(e.name) && keep(p.slice(SRC.length + 1))) out.set(p.slice(SRC.length + 1), readFileSync(p, 'utf8'))
    }
  }
  walk(SRC)
  return out
}

describe('specs never build a HOME cache path', () => {
  /** The 5 specs that name the default HOME layout on purpose: a decoy HOME, an expected default value, fake path strings, or this guard. */
  const MAY_NAME_HOME_CACHE = new Set([
    'paths.spec.ts',
    'paths-consumers.spec.ts',
    join('worklog', 'deps.spec.ts'),
    join('worklog', 'project-root.spec.ts'),
    join('worklog', 'env-isolation.spec.ts'),
    'rename-migration.spec.ts',
  ])

  it('no spec builds a HOME .cache/sessiontrace path except the 6 listed specs (paths, paths-consumers, deps, project-root, rename-migration, this one)', () => {
    const specs = srcFiles((rel) => rel.endsWith('.spec.ts'))
    expect(specs.size).toBeGreaterThan(100)
    expect(MAY_NAME_HOME_CACHE.size).toBe(6)
    const offenders = [...specs.entries()]
      .filter(([rel, text]) => !MAY_NAME_HOME_CACHE.has(rel) && (/\.cache['"]\s*,\s*['"]sessiontrace['"]/.test(stripComments(text)) || /\.cache\/sessiontrace/.test(stripComments(text))))
      .map(([rel]) => rel)
    expect(offenders).toEqual([])
  })
})

describe('home and data-dir reads', () => {
  const sources = srcFiles((rel) => !rel.endsWith('.spec.ts') && !rel.includes('__fixtures__'))
  const scans = new Map([...sources].map(([rel, text]) => [rel, scanHome(text)]))

  /**
   * Read-only readers of FOREIGN tools' data (~/.claude, ~/.cursor, ...): kept off an empty HOME by the CLI gate
   * (cli-gate.ts), so they are frozen here instead of migrated. A new mention of `homedir` anywhere else must go
   * through paths.ts. Counts are exact mentions of the identifier (imports, calls, aliases, `.call`, bracket access):
   * adding one to an allowlisted file fails too, until this map is edited on purpose.
   */
  const FROZEN_HOMEDIR_READERS: Record<string, number> = {
    [join('commands', 'doctor.ts')]: 2,
    'context-budget.ts': 4,
    'context-usage.ts': 1,
    [join('dashboard', 'index.tsx')]: 2,
    [join('optimize', '_shared.ts')]: 5,
    [join('optimize', 'waste.ts')]: 5,
    'project-path.ts': 2,
    [join('providers', 'claude.ts')]: 5,
    [join('providers', 'codex.ts')]: 2,
    [join('providers', 'copilot.ts')]: 2,
    [join('providers', 'cursor-agent.ts')]: 2,
    [join('providers', 'cursor.ts')]: 4,
    [join('providers', 'opencode.ts')]: 2,
    [join('providers', 'pi.ts')]: 3,
    [join('timeline', 'synthesize.ts')]: 2,
    'usage-ledger.ts': 2,
  }

  /** Foreign-tool data locations read from an env object (not a sessiontrace path): frozen with the reason. */
  const FROZEN_ENV_HOME_READERS: Record<string, string> = {
    [join('providers', 'opencode.ts')]: 'XDG_DATA_HOME locates the opencode data dir (foreign tool data, read-only)',
  }

  it('the scan sees the source tree', () => {
    expect(sources.size).toBeGreaterThan(150)
    expect(sources.has('paths.ts')).toBe(true)
    expect(sources.has(join('providers', 'claude.ts'))).toBe(true)
  })

  it('only paths.ts mentions homedir outside the frozen reader allowlist (exact counts)', () => {
    const found: Record<string, number> = {}
    for (const [rel, s] of scans) if (s.homedir > 0) found[rel] = s.homedir
    expect(found).toEqual({ ...FROZEN_HOMEDIR_READERS, 'paths.ts': 2 })
  })

  it('nothing uses os.userInfo()', () => {
    expect([...scans].filter(([, s]) => s.userInfo > 0).map(([rel]) => rel)).toEqual([])
  })

  it('no env object (process.env, an alias, destructuring, deps.env) is read for HOME, USERPROFILE or XDG_* outside the frozen list', () => {
    expect([...scans].filter(([, s]) => s.envHome).map(([rel]) => rel).sort()).toEqual(Object.keys(FROZEN_ENV_HOME_READERS).sort())
  })

  it('only paths.ts reads the CACHE_DIR / CONFIG_DIR overrides (an env lookup; prose and messages may name them)', () => {
    const offenders = [...sources.entries()]
      .filter(([rel, text]) => rel !== 'paths.ts' && (
        /\benv\b\s*(?:\[\s*['"`](?:TOKENTRACKER|SESSIONTRACE)_(?:CACHE|CONFIG)_DIR['"`]|\.(?:TOKENTRACKER|SESSIONTRACE)_(?:CACHE|CONFIG)_DIR\b)/.test(stripComments(text)) ||
        /\b(?:readEnv|envValue)\(\s*['"`](?:CACHE|CONFIG)_DIR['"`]/.test(stripComments(text))))
      .map(([rel]) => rel)
    expect(offenders).toEqual([])
  })

  it('no module builds a .cache or .config path for sessiontrace except paths.ts (prose like ~/.config/sessiontrace/x.json is fine)', () => {
    expect([...scans].filter(([rel, s]) => rel !== 'paths.ts' && s.pathPieces).map(([rel]) => rel)).toEqual([])
  })
})
