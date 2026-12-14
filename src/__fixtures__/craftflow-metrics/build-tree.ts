import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// Materializes the craftflow-metrics fixture tree from tree.json into a fresh temp dir.
// No literal .craftflow/ or node_modules/ tree is committed: .gitignore drops both, so a
// checked-in tree would vanish in a clean checkout and the specs would compare empty with empty.

export interface CraftflowManifest {
  version: number
  /** Root-relative posix path -> utf-8 file content. */
  files: Record<string, string>
}

const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), 'tree.json')

export function readCraftflowManifest(): CraftflowManifest {
  return JSON.parse(readFileSync(MANIFEST, 'utf8')) as CraftflowManifest
}

export function buildCraftflowFixtureTree(): { root: string; cleanup(): void } {
  const manifest = readCraftflowManifest()
  const root = mkdtempSync(join(tmpdir(), 'tt-cfm-'))
  for (const [name, content] of Object.entries(manifest.files)) {
    if (isAbsolute(name) || name.split('/').includes('..')) throw new Error(`fixture entry escapes the root: ${name}`)
    const target = resolve(root, name)
    if (!target.startsWith(root + sep)) throw new Error(`fixture entry escapes the root: ${name}`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  // Only ever removes the mkdtemp directory created above.
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
