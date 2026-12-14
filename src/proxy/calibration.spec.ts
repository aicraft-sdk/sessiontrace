import { describe, expect, it, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { writeCalibrationFile } from './calibration.js'
import { loadTokenConstants, CALIBRATION_FILENAME, DEFAULT_TOKEN_CONSTANTS } from '../token-constants.js'

const roots: string[] = []

function makeCacheDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-calibration-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('writeCalibrationFile', () => {
  it('writes calibration overrides atomically so loadTokenConstants picks them up', async () => {
    const cacheDir = makeCacheDir()
    await writeCalibrationFile({ toolTokensOverhead: 512, systemBaseTokens: 9800 }, cacheDir)

    const loaded = loadTokenConstants(cacheDir)
    expect(loaded.toolTokensOverhead).toBe(512)
    expect(loaded.systemBaseTokens).toBe(9800)
    expect(loaded.charsPerToken).toBe(DEFAULT_TOKEN_CONSTANTS.charsPerToken)
  })

  it('creates the cache directory if it does not exist yet', async () => {
    const cacheDir = path.join(makeCacheDir(), 'nested', 'does-not-exist-yet')
    await writeCalibrationFile({ toolTokensOverhead: 300 }, cacheDir)
    expect(fs.existsSync(path.join(cacheDir, CALIBRATION_FILENAME))).toBe(true)
  })

  it('never leaves a stray .tmp file behind after a successful write (atomic rename)', async () => {
    const cacheDir = makeCacheDir()
    await writeCalibrationFile({ toolTokensOverhead: 300 }, cacheDir)
    const entries = fs.readdirSync(cacheDir)
    expect(entries.some((e) => e.endsWith('.tmp'))).toBe(false)
    expect(entries).toContain(CALIBRATION_FILENAME)
  })
})
