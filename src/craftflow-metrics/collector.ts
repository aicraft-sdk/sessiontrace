// Read-only discovery of Craftflow workflow logs under the configured scan roots, ported from
// tools/metrics-dashboard/server/collector.ts. A project is any directory holding
// .craftflow/state/workflows; each *.events.jsonl (or, failing that, *.json artifact) is one workflow.
//
// Safety (this runs inside `sessiontrace serve`, over a user's whole projects tree):
//  - symlinked directories are never followed (Dirent.isDirectory() is false for links; they are only counted),
//    the depth is capped, and node_modules and build/cache directories are skipped;
//  - the only file contents read are workflow json/jsonl files: opened O_NOFOLLOW|O_NONBLOCK and fstat'ed as regular
//    files (read-file.ts), each at most MAX_*_BYTES, and only when the workflows directory's real path lies inside
//    the (real) root and is not excluded or already collected;
//  - budgets (directories, time, total bytes, abort) stop a runaway collection and say so in diagnostics.truncated;
//  - an unreadable root, directory or file is reported in `diagnostics` and never fails the collection;
//  - malformed lines are counted in `parseErrors`, never fatal.
// The roots and the exclude list arrive as parameters: nothing here reads env, config or the home directory.
import { readdir, realpath, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { Budget, DEFAULT_MAX_BYTES, DEFAULT_MAX_DIRS, DEFAULT_MAX_MS, yieldNow } from './budget.js'
import {
  buildExcludes, caseFold, defaultStatId, hasIdentities, isExcludedPath, isInside, matchExclude, matchExcludeId, probeCaseInsensitive,
  type ExcludeEntry, type Fold, type StatId,
} from './excludes.js'
import { resolveProjectLabels } from './labels.js'
import {
  computeJsonOnlyMetrics,
  computeWorkflowMetrics,
  countInvalidFields,
  hostOfEventLog,
  hostOfJsonOnly,
  type WorkflowArtifactMinimal,
} from './metrics.js'
import { readRegularFile } from './read-file.js'
import type { CollectDiagnostics, CollectOptions, CollectResult, EventRow, WorkflowMetrics } from './types.js'

export { DEFAULT_MAX_BYTES, DEFAULT_MAX_DIRS, DEFAULT_MAX_MS }
export const DEFAULT_MAX_DEPTH = 8
/** Largest events.jsonl read; a bigger log is reported in diagnostics.skippedFiles. */
export const MAX_EVENTS_BYTES = 64 * 1024 * 1024
/** Largest workflow artifact (*.json) read. */
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024

const SKIP_DIR_NAMES = new Set([
  'node_modules', 'dist', 'build', '.next', '.nx', '.turbo', 'coverage',
  '.cache', '__pycache__', '.venv', 'venv', '.nyc_output', 'worktrees',
])
const EVENTS_SUFFIX = '.events.jsonl'
const JSON_SUFFIX = '.json'

const errorCode = (err: unknown): string | undefined => {
  const c = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof c === 'string' ? c : undefined
}

/** 'yes' when the path is reachable, 'denied' on EACCES/EPERM, 'no' for anything else that is a system answer. */
async function probe(path: string): Promise<'yes' | 'no' | 'denied'> {
  try {
    await stat(path)
    return 'yes'
  } catch (err) {
    const code = errorCode(err)
    if (code === undefined) throw err
    return code === 'EACCES' || code === 'EPERM' ? 'denied' : 'no'
  }
}

function parseEvents(text: string): { events: EventRow[]; parseErrors: number } {
  const events: EventRow[] = []
  let parseErrors = 0
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const value: unknown = JSON.parse(line)
      // A line that parses to null, a number or an array is not an event.
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) events.push(value as EventRow)
      else parseErrors += 1
    } catch {
      parseErrors += 1
    }
  }
  return { events, parseErrors }
}

interface Walk {
  excludes: ExcludeEntry[]
  maxDepth: number
  diagnostics: CollectDiagnostics
  budget: Budget
  /** Real paths of the workflows directories already taken, across all roots. */
  seen: Set<string>
  statId: StatId
  /** Do any exclude entries have a file identity to compare against? (Skips a stat per directory when none do.) */
  identities: boolean
}

async function findProjectDirs(root: string, realRoot: string, w: Walk, fold: Fold): Promise<string[]> {
  const found: string[] = []
  const rel = (dir: string): string => relative(root, dir) || '.'

  async function walk(dir: string, realDir: string, depth: number): Promise<void> {
    if (!(await w.budget.tickDir())) return
    if (matchExclude(w.excludes, dir, realDir, fold)) return
    if (w.identities) {
      const id = await w.statId(dir)
      if (id && matchExcludeId(w.excludes, id)) return // the same folder under another spelling (firmlink, bind mount, ...)
    }
    const workflowsDir = join(dir, '.craftflow', 'state', 'workflows')
    const present = await probe(workflowsDir)
    if (present === 'denied') w.diagnostics.inaccessibleDirs += 1
    if (present === 'yes') {
      // The workflows directory may itself be a link: only a real path inside the root is read.
      let real = ''
      try {
        real = await realpath(workflowsDir)
      } catch (err) {
        if (errorCode(err) === undefined) throw err
      }
      if (real === '') w.diagnostics.unreadableDirs.push(rel(dir))
      else if (!isInside(real, realRoot)) w.diagnostics.outsideRoot.push(rel(dir))
      else if (await isExcludedPath(w.excludes, workflowsDir, fold, w.statId)) {
        // a link into an excluded folder, or a folder below an excluded identity: skipped like the folder itself
      } else if (w.seen.has(real)) w.diagnostics.duplicateWorkflowDirs += 1
      else {
        w.seen.add(real)
        found.push(dir)
      }
    }
    if (depth >= w.maxDepth) return

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      if (errorCode(err) === undefined) throw err
      w.diagnostics.unreadableDirs.push(rel(dir))
      return
    }
    for (const ent of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (ent.isSymbolicLink()) {
        // Never followed; a link to a directory is only counted so the user can see it was left alone.
        if (!ent.name.startsWith('.') && !SKIP_DIR_NAMES.has(ent.name)) {
          const target = await stat(join(dir, ent.name)).catch((err: unknown) => {
            if (errorCode(err) === undefined) throw err
            return null
          })
          if (target?.isDirectory()) w.diagnostics.linkedDirs += 1
        }
        continue
      }
      if (!ent.isDirectory()) continue
      if (ent.name.startsWith('.')) continue
      if (SKIP_DIR_NAMES.has(ent.name)) continue
      await walk(join(dir, ent.name), join(realDir, ent.name), depth + 1)
    }
  }

  await walk(root, realRoot, 0)
  return found
}

async function collectProject(
  dir: string,
  project: string,
  pathSegments: string[],
  w: Walk,
): Promise<{ workflows: WorkflowMetrics[]; hasCursorMarker: boolean }> {
  const { diagnostics, budget } = w
  const workflowsDir = join(dir, '.craftflow', 'state', 'workflows')
  const hasCursorMarker = (await probe(join(dir, '.craftflow', 'state', 'cursor-wf.json'))) === 'yes'
  const workflows: WorkflowMetrics[] = []

  let entries
  try {
    entries = await readdir(workflowsDir, { withFileTypes: true })
  } catch (err) {
    if (errorCode(err) === undefined) throw err
    diagnostics.unreadableDirs.push(`${project}/.craftflow/state/workflows`)
    return { workflows, hasCursorMarker }
  }
  const skip = (name: string): void => {
    diagnostics.skippedFiles.push(`${project}/${name}`)
  }
  const invalid = (name: string): void => {
    diagnostics.invalidContent.push(`${project}/${name}`)
  }
  const names = entries.map((e) => e.name).sort()
  const regular = new Set(entries.filter((e) => e.isFile()).map((e) => e.name))
  const eventFiles = names.filter((n) => n.endsWith(EVENTS_SUFFIX))
  const eventIds = new Set(eventFiles.map((n) => n.slice(0, n.length - EVENTS_SUFFIX.length)))
  const jsonFiles = names.filter((n) => n.endsWith(JSON_SUFFIX) && !n.endsWith(EVENTS_SUFFIX) && !eventIds.has(n.slice(0, n.length - JSON_SUFFIX.length)))

  /** The text of one workflow file, or null (and the reason recorded) when it must not be used. */
  async function load(file: string, cap: number): Promise<string | null> {
    if (!budget.canRead()) return null
    if (!regular.has(file)) {
      skip(file)
      return null
    }
    const r = await readRegularFile(join(workflowsDir, file), cap, budget.remainingBytes())
    await yieldNow()
    if (r.kind === 'ok') {
      budget.addBytes(r.bytes)
      return r.text
    }
    if (r.kind === 'over-budget') budget.bytesExhausted()
    else skip(file) // too-large, not-regular, unreadable
    return null
  }

  for (const file of eventFiles) {
    const text = await load(file, MAX_EVENTS_BYTES)
    if (text === null) continue
    const wfId = file.slice(0, file.length - EVENTS_SUFFIX.length)
    const parsed = parseEvents(text)
    if (countInvalidFields(parsed.events) > 0) invalid(file)
    const host = hostOfEventLog(parsed.events)
    workflows.push(computeWorkflowMetrics(wfId, project, pathSegments, parsed.events, parsed.parseErrors, host.hostGuess, host.hostSource))
  }

  for (const file of jsonFiles) {
    const text = await load(file, MAX_ARTIFACT_BYTES)
    if (text === null) continue
    const wfId = file.slice(0, file.length - JSON_SUFFIX.length)
    let artifact: WorkflowArtifactMinimal | null = null
    try {
      const value: unknown = JSON.parse(text)
      artifact = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as WorkflowArtifactMinimal) : null
    } catch {
      artifact = null
    }
    if (!artifact) {
      invalid(file) // not a workflow: bad JSON or not an object (the old collector skipped it silently)
      continue
    }
    workflows.push(computeJsonOnlyMetrics(wfId, project, pathSegments, artifact, hostOfJsonOnly(hasCursorMarker)))
  }
  return { workflows, hasCursorMarker }
}

/** Walks every root and returns the metrics of every workflow found. Roots are deduplicated. */
export async function collectCraftflowMetrics(options: CollectOptions): Promise<CollectResult> {
  const roots = [...new Set(options.scanRoots.map((r) => resolve(r)))]
  const statId = options.statId ?? defaultStatId
  const excludes = await buildExcludes(options.exclude, statId)
  const maxDepth = Number.isInteger(options.maxDepth) && (options.maxDepth as number) >= 0 ? (options.maxDepth as number) : DEFAULT_MAX_DEPTH
  const diagnostics: CollectDiagnostics = {
    unreadableDirs: [], skippedFiles: [], invalidContent: [], outsideRoot: [], inaccessibleDirs: 0, linkedDirs: 0,
    duplicateWorkflowDirs: 0, unmatchedExcludes: [], dirsVisited: 0, truncated: null,
  }
  const budget = new Budget({
    maxDirs: options.maxDirs ?? DEFAULT_MAX_DIRS,
    maxMs: options.maxMs ?? DEFAULT_MAX_MS,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    now: options.now ?? Date.now,
    signal: options.signal,
  })
  const w: Walk = { excludes, maxDepth, diagnostics, budget, seen: new Set(), statId, identities: hasIdentities(excludes) }
  const workflows: WorkflowMetrics[] = []
  const projectsScanned: string[] = []
  const projectCursorMarkers: string[] = []
  // Phase 1: walk every root and list its project directories.
  interface Prepared { root: string; dirs: string[] }
  const prepared: Prepared[] = []
  for (const root of roots) {
    let realRoot: string
    try {
      realRoot = await realpath(root)
    } catch (err) {
      if (errorCode(err) === undefined) throw err
      diagnostics.unreadableDirs.push(root)
      prepared.push({ root, dirs: [] })
      continue
    }
    const fold = caseFold(options.caseInsensitive ?? (await probeCaseInsensitive(realRoot)))
    prepared.push({ root, dirs: await findProjectDirs(root, realRoot, w, fold) })
  }

  // Phase 2: project labels. Several roots (or `disambiguate`, used for discovered roots) label each project with its
  // root's unique suffix, lengthened until no two projects spell the same; a single plain root keeps the old paths.
  const relOf = (p: Prepared, dir: string): string[] => {
    const rel = relative(p.root, dir)
    return rel === '' ? [] : rel.split(sep)
  }
  const labels = roots.length > 1 || options.disambiguate ? resolveProjectLabels(roots, prepared.map((p) => p.dirs.map((d) => relOf(p, d)))) : null

  // Phase 3: read the workflow files of every project.
  for (const [rootIndex, p] of prepared.entries()) {
    const prefix = labels?.[rootIndex] ?? []
    for (const dir of p.dirs) {
      if (!budget.canRead()) break
      const segments = [...prefix, ...relOf(p, dir)]
      const project = segments.length === 0 ? '.' : segments.join('/')
      projectsScanned.push(project)
      const found = await collectProject(dir, project, segments, w)
      if (found.hasCursorMarker) projectCursorMarkers.push(project)
      workflows.push(...found.workflows)
    }
  }

  diagnostics.dirsVisited = budget.dirs
  diagnostics.truncated = budget.reason ? { reason: budget.reason } : null
  // After a cut-short walk "matched nothing" would only mean "not reached yet".
  if (!budget.reason) diagnostics.unmatchedExcludes = excludes.filter((e) => !e.matched).map((e) => e.given)

  return {
    generatedAt: new Date().toISOString(),
    scanRoots: roots,
    scanRoot: roots[0] ?? '',
    excludedPaths: excludes.map((e) => e.given),
    projectsScanned: projectsScanned.sort(),
    projectCursorMarkers: projectCursorMarkers.sort(),
    workflows,
    diagnostics,
  }
}
