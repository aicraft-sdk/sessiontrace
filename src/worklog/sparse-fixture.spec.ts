import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeSparseFile, SPARSE_SKIP_MESSAGE } from '../__fixtures__/worklog/sparse.js'

// The sparse-file fixture proves sparse support with a small probe before it creates the big file, and leaves no probe.
const made: string[] = []
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }) })

describe('makeSparseFile', () => {
  it('creates a sparse file of the asked size and removes its probe', () => {
    const d = mkdtempSync(join(tmpdir(), 'tt-sparse-'))
    made.push(d)
    const file = join(d, 'big.bin')
    if (!makeSparseFile(file, 100 * 1024 * 1024)) {
      console.warn(SPARSE_SKIP_MESSAGE)
      expect(existsSync(file) ? statSync(file).size : 0).toBe(0) // not sparse: the big file was never created
      expect(existsSync(`${file}.probe`)).toBe(false)
      return
    }
    expect(statSync(file).size).toBe(100 * 1024 * 1024)
    expect(statSync(file).blocks * 512).toBeLessThan(50 * 1024 * 1024)
    expect(existsSync(`${file}.probe`)).toBe(false)
  })
})
