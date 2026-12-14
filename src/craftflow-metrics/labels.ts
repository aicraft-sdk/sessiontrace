// Project labels for several scan roots. A root's label is the shortest path suffix no other root shares (its folder
// name when that is unique, else the parent folders too, the whole path in the worst case), so two checkouts called
// "app" stay two projects and the label's segments are real folders the folder filter can pick. A label must also
// keep every PROJECT string unique (root label + the nested relative path of each project found below it): a nested
// project of one root can spell the same as another root's label, and then both roots are lengthened.
import { sep } from 'node:path'

const split = (root: string): string[] => root.split(sep).filter(Boolean)

/**
 * Label segments per root, in the order of `roots` (absolute, distinct paths). `minLen[i]` is the fewest path
 * components root i's label may have (capped at its full path).
 */
export function rootLabelSegments(roots: string[], minLen: number[] = []): string[][] {
  const parts = roots.map(split)
  return parts.map((mine, i) => {
    if (mine.length === 0) return ['root']
    for (let k = Math.max(1, minLen[i] ?? 1); k <= mine.length; k++) {
      const suffix = mine.slice(-k).join('/')
      if (!parts.some((other, j) => j !== i && other.slice(-k).join('/') === suffix)) return mine.slice(-k)
    }
    return mine
  })
}

/**
 * Labels such that no two distinct projects produce the same project string. `rels[i]` lists, for root i, the
 * relative path segments of every project found under it ([] = the root itself). Roots whose label collides with
 * another project's string are lengthened by one component and the check repeats; each step only lengthens, so it
 * ends (at the latest with full paths).
 */
export function resolveProjectLabels(roots: string[], rels: string[][][]): string[][] {
  const parts = roots.map(split)
  const minLen = roots.map(() => 1)
  for (;;) {
    const labels = rootLabelSegments(roots, minLen)
    const owners = new Map<string, Set<number>>()
    labels.forEach((label, i) => {
      for (const rel of rels[i] ?? []) {
        const key = [...label, ...rel].join('/')
        owners.set(key, (owners.get(key) ?? new Set<number>()).add(i))
      }
    })
    let lengthened = false
    for (const set of owners.values()) {
      if (set.size < 2) continue
      for (const i of set) {
        const label = labels[i] as string[]
        if (label.length < (parts[i] as string[]).length) {
          minLen[i] = label.length + 1
          lengthened = true
        }
      }
    }
    if (!lengthened) return labels
  }
}
