import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  readSessions,
  getMetadata,
  addTags,
  removeTags,
  setNote,
  normalizeTag,
  getMetadataPath,
} from './store.js'

let configDir: string
let originalConfigDir: string | undefined

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'tt-metadata-test-'))
  originalConfigDir = process.env['TOKENTRACKER_CONFIG_DIR']
  process.env['TOKENTRACKER_CONFIG_DIR'] = configDir
})

afterEach(() => {
  if (originalConfigDir === undefined) {
    delete process.env['TOKENTRACKER_CONFIG_DIR']
  } else {
    process.env['TOKENTRACKER_CONFIG_DIR'] = originalConfigDir
  }
  rmSync(configDir, { recursive: true, force: true })
})

describe('normalizeTag', () => {
  it('returns null for empty string', () => {
    expect(normalizeTag('')).toBeNull()
  })

  it('returns null for whitespace-only string', () => {
    expect(normalizeTag('   ')).toBeNull()
    expect(normalizeTag('\t\n')).toBeNull()
  })

  it('lowercases and trims', () => {
    expect(normalizeTag('  ABC  ')).toBe('abc')
    expect(normalizeTag('Refactor')).toBe('refactor')
  })

  it('returns null for tag > 32 chars after trim', () => {
    const tooLong = 'x'.repeat(33)
    expect(normalizeTag(tooLong)).toBeNull()
  })

  it('accepts exactly 32 chars after trim', () => {
    const exact = 'x'.repeat(32)
    expect(normalizeTag(exact)).toBe(exact)
  })

  it('accepts 32 chars with surrounding whitespace', () => {
    const exact = '  ' + 'x'.repeat(32) + '  '
    expect(normalizeTag(exact)).toBe('x'.repeat(32))
  })
})

describe('readSessions', () => {
  it('returns empty object on missing file', async () => {
    const result = await readSessions()
    expect(result).toEqual({})
  })

  it('returns empty object on malformed JSON without throwing', async () => {
    writeFileSync(getMetadataPath(), 'not valid json{')
    const result = await readSessions()
    expect(result).toEqual({})
  })

  it('returns empty object when JSON is non-object (array)', async () => {
    writeFileSync(getMetadataPath(), '[1,2,3]')
    const result = await readSessions()
    expect(result).toEqual({})
  })
})

describe('addTags', () => {
  it('persists tags to disk and round-trips via readSessions', async () => {
    await addTags('sess-1', ['refactor', 'bugfix'])
    const sessions = await readSessions()
    expect(sessions['sess-1']).toBeDefined()
    expect(sessions['sess-1']!.tags.sort()).toEqual(['bugfix', 'refactor'])
  })

  it('dedupes tags (no double-add)', async () => {
    await addTags('sess-1', ['refactor', 'bugfix'])
    await addTags('sess-1', ['refactor', 'feature'])
    const meta = await getMetadata('sess-1')
    expect(meta!.tags.sort()).toEqual(['bugfix', 'feature', 'refactor'])
  })

  it('returns the merged tag list', async () => {
    const r1 = await addTags('sess-1', ['a'])
    expect(r1.tags).toEqual(['a'])
    const r2 = await addTags('sess-1', ['b', 'a'])
    expect(r2.tags.sort()).toEqual(['a', 'b'])
  })

  it('attaches a note when provided', async () => {
    await addTags('sess-1', ['x'], 'some note')
    const meta = await getMetadata('sess-1')
    expect(meta!.note).toBe('some note')
  })

  it('records taggedAt as ISO string', async () => {
    await addTags('sess-1', ['x'])
    const meta = await getMetadata('sess-1')
    expect(meta!.taggedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('writes JSON canonical at the metadata path', async () => {
    await addTags('sess-1', ['x'])
    expect(existsSync(getMetadataPath())).toBe(true)
    const raw = readFileSync(getMetadataPath(), 'utf8')
    const parsed = JSON.parse(raw)
    expect(parsed['sess-1']).toBeDefined()
  })
})

describe('removeTags', () => {
  it('removes only specified tags', async () => {
    await addTags('sess-1', ['a', 'b', 'c'])
    const result = await removeTags('sess-1', ['b'])
    expect(result.tags.sort()).toEqual(['a', 'c'])
    const meta = await getMetadata('sess-1')
    expect(meta!.tags.sort()).toEqual(['a', 'c'])
  })

  it('is a no-op when removing tags that are not present', async () => {
    await addTags('sess-1', ['a'])
    const result = await removeTags('sess-1', ['nonexistent'])
    expect(result.tags).toEqual(['a'])
  })

  it('returns empty tags when session has no metadata yet', async () => {
    const result = await removeTags('sess-unknown', ['anything'])
    expect(result.tags).toEqual([])
  })
})

describe('setNote', () => {
  it('persists a note independently of tags', async () => {
    await setNote('sess-1', 'just a note')
    const meta = await getMetadata('sess-1')
    expect(meta!.note).toBe('just a note')
    expect(meta!.tags).toEqual([])
  })

  it('overwrites an existing note', async () => {
    await setNote('sess-1', 'old')
    await setNote('sess-1', 'new')
    const meta = await getMetadata('sess-1')
    expect(meta!.note).toBe('new')
  })
})

describe('getMetadata', () => {
  it('returns undefined for unknown session', async () => {
    const meta = await getMetadata('nonexistent')
    expect(meta).toBeUndefined()
  })
})

describe('atomic write', () => {
  it('uses tmp+rename so partial writes do not leave a corrupted file', async () => {
    await addTags('sess-1', ['x'])
    // After successful write, tmp file should be gone (rename consumed it).
    const dirContents = readdirSync(configDir)
    const tmpFiles = dirContents.filter((f) => f.endsWith('.tmp'))
    expect(tmpFiles).toHaveLength(0)
    expect(dirContents).toContain('sessions.json')
  })
})

describe('concurrent writes', () => {
  it('two concurrent addTags calls both eventually succeed (no data loss for last-write-wins on the same key, both keys for different keys)', async () => {
    // Different sessions: both writes must land.
    await Promise.all([
      addTags('sess-A', ['alpha']),
      addTags('sess-B', ['beta']),
    ])
    const sessions = await readSessions()
    expect(sessions['sess-A']).toBeDefined()
    expect(sessions['sess-B']).toBeDefined()
  })
})
