/**
 * Tests for AI summary module.
 * Uses vi.mock to avoid real child_process and fs calls.
 * Follows ESM mock pattern: .js extensions in import paths.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest'

// Mock child_process before importing the module
vi.mock('child_process', () => ({
  execFile: vi.fn(),
}))

// Mock fs/promises for cache read/write
vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  rename: vi.fn(),
  access: vi.fn(),
}))

// Mock the which-like execFile for detection
import { execFile } from 'child_process'
import * as fsPromises from 'fs/promises'

import {
  detectSummaryCli,
  buildSummaryPrompt,
  generateSummary,
  getCachedSummary,
  TIMELINE_SUMMARY_JS,
} from './summary.js'

const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>
const mockReadFile = fsPromises.readFile as ReturnType<typeof vi.fn>
const mockWriteFile = fsPromises.writeFile as ReturnType<typeof vi.fn>
const mockMkdir = fsPromises.mkdir as ReturnType<typeof vi.fn>
const mockRename = fsPromises.rename as ReturnType<typeof vi.fn>
const mockAccess = fsPromises.access as ReturnType<typeof vi.fn>

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeEvents(count: number, toolName = 'Read') {
  return Array.from({ length: count }, (_, i) => ({
    ts: new Date(Date.now() + i * 1000).toISOString(),
    hookType: 'PreToolUse' as const,
    toolName,
    sessionId: 'sess-abc',
    projectId: 'proj-1',
    cwd: '/proj',
  }))
}

// ---------------------------------------------------------------------------
// detectSummaryCli
// ---------------------------------------------------------------------------
describe('detectSummaryCli', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns "cursor" when cursor is on PATH (auto mode)', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      cb(null, '/usr/local/bin/cursor\n')
    })
    const result = await detectSummaryCli('auto', undefined)
    expect(result).toBe('cursor')
  })

  it('returns "claude" when cursor not found but claude is on PATH (auto mode)', async () => {
    let callCount = 0
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      callCount++
      if (callCount === 1) {
        // which cursor fails
        cb(new Error('not found'), '')
      } else {
        // which claude succeeds
        cb(null, '/usr/local/bin/claude\n')
      }
    })
    const result = await detectSummaryCli('auto', undefined)
    expect(result).toBe('claude')
  })

  it('returns null when neither cursor nor claude found (auto mode)', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      cb(new Error('not found'), '')
    })
    const result = await detectSummaryCli('auto', undefined)
    expect(result).toBeNull()
  })

  it('returns explicit summaryCli from config (cursor override)', async () => {
    // Should NOT call execFile at all — config explicit wins
    const result = await detectSummaryCli('cursor', undefined)
    expect(result).toBe('cursor')
    expect(mockExecFile).not.toHaveBeenCalled()
  })

  it('returns explicit summaryCli from config (claude override)', async () => {
    const result = await detectSummaryCli('claude', undefined)
    expect(result).toBe('claude')
    expect(mockExecFile).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// buildSummaryPrompt
// ---------------------------------------------------------------------------
describe('buildSummaryPrompt', () => {
  it('includes session id in the prompt', () => {
    const events = makeEvents(5)
    const prompt = buildSummaryPrompt('sess-abc', events)
    expect(prompt).toContain('sess-abc')
  })

  it('includes tool call count', () => {
    const events = makeEvents(10, 'Bash')
    const prompt = buildSummaryPrompt('sess-abc', events)
    expect(prompt).toContain('10')
  })

  it('includes top tools section', () => {
    const events = [
      ...makeEvents(5, 'Read'),
      ...makeEvents(3, 'Edit'),
      ...makeEvents(2, 'Bash'),
    ]
    const prompt = buildSummaryPrompt('sess-abc', events)
    expect(prompt).toContain('Read')
    expect(prompt).toContain('Edit')
  })

  it('stays under 800 tokens (approx 3200 chars)', () => {
    // 1000 events — prompt should remain compact
    const events = makeEvents(1000, 'Read')
    const prompt = buildSummaryPrompt('sess-abc', events)
    // 800 tokens ≈ 3200 chars (4 chars/token average)
    expect(prompt.length).toBeLessThan(3200)
  })

  it('returns a non-empty string for empty event list', () => {
    const prompt = buildSummaryPrompt('sess-abc', [])
    expect(typeof prompt).toBe('string')
    expect(prompt.length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// getCachedSummary
// ---------------------------------------------------------------------------
describe('getCachedSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns cached content when cache file exists', async () => {
    mockReadFile.mockResolvedValue('# Summary\nThis session did X.')
    const result = await getCachedSummary('sess-abc')
    expect(result).toBe('# Summary\nThis session did X.')
  })

  it('returns null when cache file does not exist', async () => {
    const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    mockReadFile.mockRejectedValue(err)
    const result = await getCachedSummary('sess-abc')
    expect(result).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// generateSummary — claude CLI path
// ---------------------------------------------------------------------------
describe('generateSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockMkdir.mockResolvedValue(undefined)
    mockWriteFile.mockResolvedValue(undefined)
    mockRename.mockResolvedValue(undefined)
  })

  it('calls claude with -p flag and returns stdout', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(null, '# AI Summary\nDone.', '')
    })
    const events = makeEvents(3)
    const result = await generateSummary('claude', 'sess-abc', events)
    expect(result).toBe('# AI Summary\nDone.')
    expect(mockExecFile).toHaveBeenCalledWith(
      'claude',
      expect.arrayContaining(['-p']),
      expect.anything(),
      expect.any(Function),
    )
  })

  it('writes result to cache file atomically (tmp + rename)', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(null, '# Result', '')
    })
    const events = makeEvents(2)
    await generateSummary('claude', 'sess-abc', events)
    expect(mockMkdir).toHaveBeenCalled()
    expect(mockWriteFile).toHaveBeenCalledWith(expect.stringContaining('.tmp'), '# Result', 'utf-8')
    expect(mockRename).toHaveBeenCalled()
  })

  it('throws when CLI exits non-zero', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(new Error('exit code 1'), '', 'error output')
    })
    const events = makeEvents(2)
    await expect(generateSummary('claude', 'sess-abc', events)).rejects.toThrow()
  })

  it('uses cursor command when cli is cursor', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(null, 'cursor summary output', '')
    })
    const events = makeEvents(2)
    const result = await generateSummary('cursor', 'sess-abc', events)
    expect(result).toBe('cursor summary output')
    expect(mockExecFile).toHaveBeenCalledWith(
      'cursor',
      expect.any(Array),
      expect.anything(),
      expect.any(Function),
    )
  })

  // H1 — empty stdout must NOT be cached, must throw
  it('throws when CLI returns empty stdout (cache poisoning guard)', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(null, '', '') // empty stdout
    })
    const events = makeEvents(2)
    await expect(generateSummary('claude', 'sess-abc', events)).rejects.toThrow()
    // writeCachedSummary should NOT have been called (no mkdir/writeFile/rename)
    expect(mockMkdir).not.toHaveBeenCalled()
    expect(mockWriteFile).not.toHaveBeenCalled()
  })

  it('throws when CLI returns whitespace-only stdout (cache poisoning guard)', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(null, '   \n\t  ', '') // whitespace only
    })
    const events = makeEvents(2)
    await expect(generateSummary('claude', 'sess-abc', events)).rejects.toThrow()
    expect(mockWriteFile).not.toHaveBeenCalled()
  })

  // H4 — cursor fails → fallback to claude
  it('falls back to claude when cursor throws', async () => {
    let callCount = 0
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      callCount++
      if (callCount === 1) {
        // cursor call fails
        cb(new Error('cursor chat failed'), '', 'error')
      } else {
        // claude fallback succeeds
        cb(null, 'claude fallback output', '')
      }
    })
    const events = makeEvents(2)
    const result = await generateSummary('cursor', 'sess-abc', events)
    expect(result).toBe('claude fallback output')
    expect(callCount).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// getCachedSummary — H2 non-ENOENT errors should go to stderr
// ---------------------------------------------------------------------------
describe('getCachedSummary — non-ENOENT errors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns null on EACCES and writes to stderr', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const err = Object.assign(new Error('EACCES'), { code: 'EACCES' })
    mockReadFile.mockRejectedValue(err)
    const result = await getCachedSummary('sess-abc')
    expect(result).toBeNull()
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('EACCES'))
    stderrSpy.mockRestore()
  })

  it('returns null on EIO and writes to stderr', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const err = Object.assign(new Error('EIO'), { code: 'EIO' })
    mockReadFile.mockRejectedValue(err)
    const result = await getCachedSummary('sess-abc')
    expect(result).toBeNull()
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('EIO'))
    stderrSpy.mockRestore()
  })
})

// ---------------------------------------------------------------------------
// C1 — path traversal guard in getCachedSummary
// ---------------------------------------------------------------------------
describe('getCachedSummary — path traversal guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns null for session id containing path traversal (..)', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const result = await getCachedSummary('../../../etc/passwd')
    expect(result).toBeNull()
    // Should NOT have called readFile (rejected before fs access)
    expect(mockReadFile).not.toHaveBeenCalled()
    stderrSpy.mockRestore()
  })

  it('returns null for session id containing slash (path traversal)', async () => {
    const result = await getCachedSummary('valid/../../etc/passwd')
    expect(result).toBeNull()
    expect(mockReadFile).not.toHaveBeenCalled()
  })

  it('accepts a valid session id (alphanumeric, hyphens, underscores)', async () => {
    mockReadFile.mockResolvedValue('# Summary')
    const result = await getCachedSummary('sess-abc_123')
    expect(result).toBe('# Summary')
  })
})

// ---------------------------------------------------------------------------
// H3 — --all loop sets exitCode=1 on per-session error
// Note: we test the inner logic directly by confirming the pattern exists in
// summarize.ts since we cannot easily shell out to Commander in unit tests.
// We test that generateSummary error propagates the right way.
// ---------------------------------------------------------------------------
describe('generateSummary — error propagation for --all path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockMkdir.mockResolvedValue(undefined)
    mockWriteFile.mockResolvedValue(undefined)
    mockRename.mockResolvedValue(undefined)
  })

  it('throws an error when CLI fails so --all catch can set exitCode=1', async () => {
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(new Error('CLI failed: permission denied'), '', '')
    })
    const events = makeEvents(2)
    await expect(generateSummary('claude', 'sess-1', events)).rejects.toThrow('CLI failed: permission denied')
  })
})

// ---------------------------------------------------------------------------
// M1 — TIMELINE_SUMMARY_JS must contain clearSummaryOverlay
// ---------------------------------------------------------------------------
describe('TIMELINE_SUMMARY_JS', () => {
  it('contains clearSummaryOverlay function definition', () => {
    expect(TIMELINE_SUMMARY_JS).toContain('clearSummaryOverlay')
  })

  it('exposes clearSummaryOverlay on window', () => {
    expect(TIMELINE_SUMMARY_JS).toContain('window.clearSummaryOverlay')
  })

  it('uses console.error in .catch handler (M3)', () => {
    expect(TIMELINE_SUMMARY_JS).toContain('console.error')
  })

  // M-NEW-1 — non-2xx HTTP responses must reject, not resolve as null
  it('rejects non-2xx responses with Promise.reject (M-NEW-1)', () => {
    // Must NOT use the silent null pattern
    expect(TIMELINE_SUMMARY_JS).not.toContain('r.ok ? r.json() : null')
    // Must use Promise.reject on non-ok
    expect(TIMELINE_SUMMARY_JS).toContain('Promise.reject')
  })
})

// ---------------------------------------------------------------------------
// H-NEW-1 — writeCachedSummary must validate sessionId before writing
// ---------------------------------------------------------------------------
describe('writeCachedSummary — path traversal guard on write path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockMkdir.mockResolvedValue(undefined)
    mockWriteFile.mockResolvedValue(undefined)
    mockRename.mockResolvedValue(undefined)
  })

  it('throws "invalid session id" for traversal attempt on write path (H-NEW-1)', async () => {
    // We need to trigger writeCachedSummary indirectly via generateSummary
    // But writeCachedSummary is not exported — test by using generateSummary
    // with a traversal sessionId. The guard must fire before the fs write.
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb(null, 'some output', '')
    })
    const events = makeEvents(2)
    await expect(generateSummary('claude', '../../../etc/passwd', events)).rejects.toThrow('invalid session id')
    // Must NOT have called writeFile (traversal blocked before fs access)
    expect(mockWriteFile).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// H-NEW-2 — cursor fallback bare catch must log to stderr
// ---------------------------------------------------------------------------
describe('generateSummary — cursor fallback logging (H-NEW-2)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockMkdir.mockResolvedValue(undefined)
    mockWriteFile.mockResolvedValue(undefined)
    mockRename.mockResolvedValue(undefined)
  })

  it('writes "cursor failed" message to stderr when cursor throws and falls back to claude (H-NEW-2)', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let callCount = 0
    mockExecFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      callCount++
      if (callCount === 1) {
        cb(new Error('spawn cursor ENOENT'), '', '')
      } else {
        cb(null, 'claude fallback result', '')
      }
    })
    const events = makeEvents(2)
    const result = await generateSummary('cursor', 'sess-abc', events)
    expect(result).toBe('claude fallback result')
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('cursor failed'))
    stderrSpy.mockRestore()
  })
})
