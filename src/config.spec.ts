import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readConfig, saveConfig, readOptimizeBoundary, recordOptimizeBoundary } from './config.js'

const roots: string[] = []
function makeConfigPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tokentracker-config-test-'))
  roots.push(dir)
  return join(dir, 'config.json')
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('readConfig/saveConfig with explicit configPath', () => {
  it('round-trips a config object through an explicit path override', async () => {
    const configPath = makeConfigPath()
    await saveConfig({ theme: 'default' }, configPath)
    expect(existsSync(configPath)).toBe(true)
    const loaded = await readConfig(configPath)
    expect(loaded.theme).toBe('default')
  })

  it('returns {} when the override path does not exist yet', async () => {
    const configPath = makeConfigPath()
    expect(await readConfig(configPath)).toEqual({})
  })
})

describe('readConfig error handling', () => {
  it('writes a stderr warning when the read fails for a reason other than ENOENT (e.g. EISDIR)', async () => {
    const configPath = makeConfigPath()
    // A directory in place of the expected file reliably produces a non-ENOENT
    // read error (EISDIR) cross-platform, without relying on permission bits.
    mkdirSync(configPath)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const result = await readConfig(configPath)
      expect(result).toEqual({})
      expect(stderrSpy).toHaveBeenCalled()
      const warningText = stderrSpy.mock.calls.map((call) => String(call[0])).join('')
      expect(warningText).toContain(configPath)
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('does NOT write a stderr warning for the plain ENOENT (file-does-not-exist-yet) case', async () => {
    const configPath = makeConfigPath()
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const result = await readConfig(configPath)
      expect(result).toEqual({})
      expect(stderrSpy).not.toHaveBeenCalled()
    } finally {
      stderrSpy.mockRestore()
    }
  })

  it('writes a stderr warning when the config file contains malformed JSON', async () => {
    const configPath = makeConfigPath()
    writeFileSync(configPath, '{ invalid', 'utf-8')
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const result = await readConfig(configPath)
      expect(result).toEqual({})
      expect(stderrSpy).toHaveBeenCalled()
      const warningText = stderrSpy.mock.calls.map((call) => String(call[0])).join('')
      expect(warningText).toContain(configPath)
    } finally {
      stderrSpy.mockRestore()
    }
  })
})

describe.each([
  ['null', 'null'],
  ['a bare string', '"just a string"'],
  ['a bare number', '42'],
  ['a bare array', '[1,2,3]'],
])('readConfig given raw file contents that is %s', (_label, rawJson) => {
  it('returns {} instead of the raw primitive', async () => {
    const configPath = makeConfigPath()
    writeFileSync(configPath, rawJson, 'utf-8')
    expect(await readConfig(configPath)).toEqual({})
  })

  it('writes a stderr warning including the config path and reason', async () => {
    const configPath = makeConfigPath()
    writeFileSync(configPath, rawJson, 'utf-8')
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const result = await readConfig(configPath)
      expect(result).toEqual({})
      expect(stderrSpy).toHaveBeenCalled()
      const warningText = stderrSpy.mock.calls.map((call) => String(call[0])).join('')
      expect(warningText).toContain(configPath)
    } finally {
      stderrSpy.mockRestore()
    }
  })
})

describe.each([
  ['null', 'null'],
  ['a bare string', '"just a string"'],
  ['a bare number', '42'],
  ['a bare array', '[1,2,3]'],
])('readOptimizeBoundary given raw file contents that is %s', (_label, rawJson) => {
  it('returns undefined instead of throwing', async () => {
    const configPath = makeConfigPath()
    writeFileSync(configPath, rawJson, 'utf-8')
    await expect(readOptimizeBoundary(configPath)).resolves.toBeUndefined()
  })
})

describe.each([
  ['null', 'null'],
  ['a bare string', '"just a string"'],
  ['a bare number', '42'],
  ['a bare array', '[1,2,3]'],
])('recordOptimizeBoundary given raw file contents that is %s', (_label, rawJson) => {
  it('overwrites with a fresh object instead of throwing', async () => {
    const configPath = makeConfigPath()
    writeFileSync(configPath, rawJson, 'utf-8')
    await expect(
      recordOptimizeBoundary('2026-08-08T10:00:00.000Z', '/fake/settings.json', configPath),
    ).resolves.toBeUndefined()
    const boundary = await readOptimizeBoundary(configPath)
    expect(boundary).toEqual({ ts: '2026-08-08T10:00:00.000Z', settingsPath: '/fake/settings.json' })
  })
})

describe('readOptimizeBoundary/recordOptimizeBoundary', () => {
  it('returns undefined when no boundary has ever been recorded', async () => {
    const configPath = makeConfigPath()
    expect(await readOptimizeBoundary(configPath)).toBeUndefined()
  })

  it('records and reads back a boundary', async () => {
    const configPath = makeConfigPath()
    await recordOptimizeBoundary('2026-08-08T10:00:00.000Z', '/fake/settings.json', configPath)
    const boundary = await readOptimizeBoundary(configPath)
    expect(boundary).toEqual({ ts: '2026-08-08T10:00:00.000Z', settingsPath: '/fake/settings.json' })
  })

  it('overwrites a prior boundary with the most recent apply', async () => {
    const configPath = makeConfigPath()
    await recordOptimizeBoundary('2026-08-01T00:00:00.000Z', '/fake/settings.json', configPath)
    await recordOptimizeBoundary('2026-08-08T10:00:00.000Z', '/fake/settings.json', configPath)
    const boundary = await readOptimizeBoundary(configPath)
    expect(boundary?.ts).toBe('2026-08-08T10:00:00.000Z')
  })

  it('preserves other config fields when recording a boundary', async () => {
    const configPath = makeConfigPath()
    await saveConfig({ theme: 'default' }, configPath)
    await recordOptimizeBoundary('2026-08-08T10:00:00.000Z', '/fake/settings.json', configPath)
    const loaded = await readConfig(configPath)
    expect(loaded.theme).toBe('default')
    expect(loaded.lastOptimizeBoundary?.ts).toBe('2026-08-08T10:00:00.000Z')
  })
})
