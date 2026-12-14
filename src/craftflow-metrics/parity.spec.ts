import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectCraftflowMetrics } from './collector.js'
import { buildCraftflowFixtureTree, readCraftflowManifest } from '../__fixtures__/craftflow-metrics/build-tree.js'

// Golden-only collector parity. The golden file was produced by the original standalone craftflow dashboard collector
// (fixture parity and real-data parity were proven equal before that tool was removed; see ADR-0059 addendum).
const HERE = dirname(fileURLToPath(import.meta.url))
const GOLDEN = resolve(HERE, '../__fixtures__/craftflow-metrics/golden.json')

interface Row { project: string; workflowUuid: string }
interface Snapshot { workflows: Row[]; projectsScanned: string[]; projectCursorMarkers: string[] }

const byKey = (a: Row, b: Row): number => (a.project + '\0' + a.workflowUuid).localeCompare(b.project + '\0' + b.workflowUuid)

function snapshot(r: Snapshot): Snapshot {
  return { workflows: [...r.workflows].sort(byKey), projectsScanned: r.projectsScanned, projectCursorMarkers: r.projectCursorMarkers }
}

/** Distinct workflow ids the manifest holds outside node_modules, so an empty tree can never pass as empty-vs-empty. */
function manifestWorkflowCount(): number {
  const ids = new Set<string>()
  for (const name of Object.keys(readCraftflowManifest().files)) {
    if (name.split('/').includes('node_modules')) continue
    const m = /^(.*)\/\.craftflow\/state\/workflows\/([^/]+?)(\.events\.jsonl|\.json)$/.exec(name)
    if (m) ids.add(`${m[1]}\0${m[2]}`)
  }
  return ids.size
}

describe('craftflow collector golden parity', () => {
  let tree: { root: string; cleanup(): void }

  beforeAll(() => {
    tree = buildCraftflowFixtureTree()
  })
  afterAll(() => tree.cleanup())

  it('fixture tree matches the committed golden snapshot', async () => {
    if (!existsSync(GOLDEN)) throw new Error(`golden.json is missing: ${GOLDEN}`)
    const got = snapshot(await collectCraftflowMetrics({ scanRoots: [tree.root], exclude: [] }))
    expect(manifestWorkflowCount()).toBeGreaterThanOrEqual(4)
    expect(got.workflows).toHaveLength(manifestWorkflowCount())
    expect(got).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')))
  })
})
