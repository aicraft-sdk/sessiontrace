import { describe, expect, it, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { runProxyCommand } from './proxy.js'
import type { ProxyServerHandle } from '../proxy/server.js'
import type { CapturedAnthropicRequest } from '../proxy/analyze.js'

const roots: string[] = []
const origCacheDir = process.env['TOKENTRACKER_CACHE_DIR']

function makeCacheDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-cmd-'))
  roots.push(dir)
  process.env['TOKENTRACKER_CACHE_DIR'] = dir
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  process.env['TOKENTRACKER_CACHE_DIR'] = origCacheDir
  vi.restoreAllMocks()
})

function fakeHandle(captures: CapturedAnthropicRequest[]): ProxyServerHandle {
  return {
    server: {} as ProxyServerHandle['server'],
    port: 7979,
    getCapturedRequests: () => captures,
    close: vi.fn(async () => {}),
  }
}

describe('runProxyCommand — no captures', () => {
  it('returns null and writes nothing when the operator stops before any request was captured', async () => {
    const cacheDir = makeCacheDir()
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const result = await runProxyCommand(
      {},
      {
        start: async () => fakeHandle([]),
        waitForStop: async () => {},
      },
    )

    expect(result).toBeNull()
    expect(fs.readdirSync(cacheDir)).toEqual([])
    expect(stderrSpy.mock.calls.some((c) => String(c[0]).includes('no requests captured'))).toBe(true)
  })
})

describe('runProxyCommand — captured requests present', () => {
  it('writes a ranked markdown report and a calibration file to the gitignored cache dir, never the repo', async () => {
    const cacheDir = makeCacheDir()
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const writeCalibration = vi.fn(async (overrides: unknown, dir?: string) => `${dir}/token-calibration.json`)

    const captured: CapturedAnthropicRequest = {
      model: 'claude-sonnet-4-5',
      system: [{ type: 'text', text: 'You are Claude Code, a helpful CLI assistant for engineering tasks.' }],
      tools: [
        { name: 'Bash', description: 'Executes a bash command', input_schema: { type: 'object' } },
        { name: 'Read', description: 'Reads a file', input_schema: { type: 'object' } },
      ],
      messages: [{ role: 'user', content: 'hello' }],
    }

    const result = await runProxyCommand(
      {},
      {
        start: async () => fakeHandle([captured]),
        waitForStop: async () => {},
        writeCalibration,
      },
    )

    expect(result).not.toBeNull()
    expect(result!.capturedCount).toBe(1)

    const reportPath = path.join(cacheDir, 'proxy-report.md')
    expect(fs.existsSync(reportPath)).toBe(true)
    const reportContent = fs.readFileSync(reportPath, 'utf-8')
    expect(reportContent).toContain('| Rank | Segment | Category | Tokens | Bytes |')
    expect(reportContent).toContain('Bash')

    expect(writeCalibration).toHaveBeenCalledTimes(1)
    const [overrides] = writeCalibration.mock.calls[0]!
    expect((overrides as { toolTokensOverhead?: number }).toolTokensOverhead).toBeGreaterThan(0)

    // Secrets discipline: stdout only ever sees the ranked table (names +
    // counts), never raw captured request content beyond what's already in
    // the table, and the report path printed must be the gitignored cache,
    // not a repo path.
    const printed = stdoutSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(printed).toContain(cacheDir)
    expect(printed).not.toContain('docs/plans')
  })
})

describe('runProxyCommand — analysis failure on a malformed captured request shape', () => {
  it('surfaces an actionable message and the captured count instead of an opaque top-level error that discards the whole session', async () => {
    makeCacheDir()
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    // Even after defensive Array.isArray() guards in analyze.ts, a captured
    // request can still contain shapes those guards don't anticipate (e.g. a
    // null entry inside an otherwise well-formed system-block array) —
    // exercising the commands/proxy.ts-level try/catch, not analyze.ts's own
    // guards.
    const malformed = {
      system: [null, { type: 'text', text: 'hi' }],
    } as unknown as CapturedAnthropicRequest

    const result = await runProxyCommand(
      {},
      {
        start: async () => fakeHandle([malformed]),
        waitForStop: async () => {},
      },
    )

    expect(result).toBeNull()

    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    // Actionable: names the captured count and the underlying cause, not a
    // bare stack trace or a silently-empty exit.
    expect(errPrinted).toMatch(/captured 1 request/i)
    expect(errPrinted).toMatch(/failed to analyze/i)
  })
})

describe('runProxyCommand — persistence failure after the report was already computed', () => {
  it('still surfaces the already-computed ranked table even when writeCalibration fails (disk full, EACCES, etc.)', async () => {
    makeCacheDir()
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const writeCalibration = vi.fn(async () => {
      throw new Error('ENOSPC: no space left on device')
    })

    const captured: CapturedAnthropicRequest = {
      model: 'claude-sonnet-4-5',
      system: [{ type: 'text', text: 'You are Claude Code, a helpful CLI assistant for engineering tasks.' }],
      tools: [{ name: 'Bash', description: 'Executes a bash command', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'hello' }],
    }

    // The write failure must not swallow the report the operator already
    // paid for computing — it must reach stdout before the write is even
    // attempted, so the operator never loses the whole session's output to
    // a disk error. And it must not rethrow: the specific message below is
    // already printed here, so rethrowing would make register()'s own catch
    // print a second, less specific message for the same failure (REM-FIX
    // round 2 — previously this path rethrew and register() re-printed).
    const result = await runProxyCommand(
      {},
      {
        start: async () => fakeHandle([captured]),
        waitForStop: async () => {},
        writeCalibration,
      },
    )
    expect(result).toBeNull()

    const printed = stdoutSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(printed).toContain('| Rank | Segment | Category | Tokens | Bytes |')
    expect(printed).toContain('Bash')

    const errPrinted = stderrSpy.mock.calls.map((c) => String(c[0])).join('')
    expect(errPrinted).toMatch(/ENOSPC|failed to write/i)
  })
})
