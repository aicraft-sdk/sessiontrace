import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openDb } from '../timeline/index/db.js'
import { ingestEvent } from '../timeline/index/ingest.js'
import type { DatabaseSyncInstance } from '../timeline/index/db.js'
import type { TimelineEvent } from '../timeline/types.js'
import { formatHoldoutReport, runHoldoutCommand } from './index.js'
import type { WindowStats } from './stats.js'

describe('formatHoldoutReport', () => {
  const boundary = { ts: '2026-08-08T10:00:00.000Z', source: 'last-optimize' as const }

  it('reports "not enough session history" when either window has n < 2', () => {
    const control: WindowStats = { n: 0, mean: 0, stddev: 0 }
    const treatment: WindowStats = { n: 5, mean: 100, stddev: 10 }
    const out = formatHoldoutReport(boundary, control, treatment)
    expect(out).toContain('Not enough session history in the control window to compare')
  })

  it('reports both windows when both are insufficient', () => {
    const control: WindowStats = { n: 1, mean: 10, stddev: 0 }
    const treatment: WindowStats = { n: 0, mean: 0, stddev: 0 }
    const out = formatHoldoutReport(boundary, control, treatment)
    expect(out).toContain('Not enough session history in the control and treatment windows to compare')
  })

  it('prints the CI and a low-confidence label when a window is below LOW_DATA_THRESHOLD (20) but n >= 2', () => {
    const control: WindowStats = { n: 5, mean: 100, stddev: 7.9057 }
    const treatment: WindowStats = { n: 5, mean: 80, stddev: 7.9057 }
    const out = formatHoldoutReport(boundary, control, treatment)
    expect(out).toContain('Low confidence')
    expect(out).toContain('fewer than 20 sessions')
    expect(out).toMatch(/95% CI/)
  })

  it('prints a full-confidence report with no low-confidence label when both windows have n >= 20', () => {
    const control: WindowStats = { n: 25, mean: 100, stddev: 8 }
    const treatment: WindowStats = { n: 25, mean: 80, stddev: 8 }
    const out = formatHoldoutReport(boundary, control, treatment)
    expect(out).not.toContain('Low confidence')
    expect(out).toMatch(/95% CI/)
  })

  it('always includes the retrospective-natural-experiment disclaimer', () => {
    const control: WindowStats = { n: 25, mean: 100, stddev: 8 }
    const treatment: WindowStats = { n: 25, mean: 80, stddev: 8 }
    const out = formatHoldoutReport(boundary, control, treatment)
    expect(out).toContain('retrospective natural-experiment comparison')
    expect(out).toContain('not a randomized controlled holdout')
  })
})

describe('runHoldoutCommand (integration)', () => {
  let root: string
  let db: DatabaseSyncInstance
  let configPath: string

  const sample = (overrides: Partial<TimelineEvent> = {}): TimelineEvent => ({
    ts: '2026-04-27T12:00:00.000Z',
    sessionId: 'sess-1',
    projectId: '-Users-david-foo',
    cwd: '/Users/david/foo',
    hookType: 'PostToolUse',
    ...overrides,
  })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'holdout-index-integration-'))
    db = openDb(join(root, 'index.sqlite'))
    configPath = join(root, 'config.json')
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('prints a full report end-to-end given an explicit --since boundary', async () => {
    for (let i = 0; i < 3; i++) {
      ingestEvent(sample({ ts: `2026-04-0${i + 1}T00:00:00.000Z`, sessionId: `pre-${i}`, toolUseId: `p${i}`, tokens: { input: 100, output: 20 } }), db)
    }
    for (let i = 0; i < 3; i++) {
      ingestEvent(sample({ ts: `2026-04-2${i}T00:00:00.000Z`, sessionId: `post-${i}`, toolUseId: `q${i}`, tokens: { input: 80, output: 15 } }), db)
    }
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await runHoldoutCommand({ since: '2026-04-10T00:00:00.000Z' }, db, configPath)

    expect(stdoutSpy).toHaveBeenCalled()
    const output = stdoutSpy.mock.calls.map(c => c[0]).join('')
    expect(output).toContain('sessiontrace holdout comparison')
    stdoutSpy.mockRestore()
  })

  it('prints the exact missing-boundary error and sets exitCode=1 when no boundary can be resolved', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const originalExitCode = process.exitCode
    process.exitCode = undefined

    await runHoldoutCommand({}, db, configPath)

    expect(process.exitCode).toBe(1)
    expect(stderrSpy.mock.calls.some(c => typeof c[0] === 'string' && c[0].includes('No optimization boundary found'))).toBe(true)

    process.exitCode = originalExitCode
    stderrSpy.mockRestore()
  })

  it('does not double-count a session whose event ts exactly equals the boundary', async () => {
    ingestEvent(sample({ ts: '2026-04-10T00:00:00.000Z', sessionId: 'pre-0', toolUseId: 'pre-0-a', tokens: { input: 100, output: 20 } }), db)
    ingestEvent(sample({ ts: '2026-04-11T00:00:00.000Z', sessionId: 'pre-1', toolUseId: 'pre-1-a', tokens: { input: 100, output: 20 } }), db)
    ingestEvent(sample({ ts: '2026-04-15T00:00:00.000Z', sessionId: 'boundary-sess', toolUseId: 'boundary-a', tokens: { input: 50, output: 10 } }), db)
    ingestEvent(sample({ ts: '2026-04-20T00:00:00.000Z', sessionId: 'post-0', toolUseId: 'post-0-a', tokens: { input: 80, output: 15 } }), db)
    ingestEvent(sample({ ts: '2026-04-21T00:00:00.000Z', sessionId: 'post-1', toolUseId: 'post-1-a', tokens: { input: 80, output: 15 } }), db)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await runHoldoutCommand({ since: '2026-04-15T00:00:00.000Z' }, db, configPath)

    const output = stdoutSpy.mock.calls.map(c => c[0]).join('')
    const controlN = Number(/Control \(before\):\s+n=(\d+)/.exec(output)?.[1])
    const treatmentN = Number(/Treatment \(after\):\s+n=(\d+)/.exec(output)?.[1])
    // 5 unique sessions total. The boundary-timestamped session must land
    // in exactly one window (treatment, since since/until is ts >= boundary),
    // not both.
    expect(controlN).toBe(2)
    expect(treatmentN).toBe(3)
    stdoutSpy.mockRestore()
  })

  it('sets process.exitCode=1 and writes a tokentracker-prefixed stderr message when a downstream call throws after boundary resolution', async () => {
    ingestEvent(sample({ ts: '2026-04-10T00:00:00.000Z', sessionId: 'pre-0', toolUseId: 'pre-0-a', tokens: { input: 100, output: 20 } }), db)
    ingestEvent(sample({ ts: '2026-04-20T00:00:00.000Z', sessionId: 'post-0', toolUseId: 'post-0-a', tokens: { input: 80, output: 15 } }), db)
    // resolveBoundary's own db access (eventTimeRange -> sessionsForRange)
    // must still succeed so this test isolates the *downstream* (post-
    // resolveBoundary) throw path -- sessionsForRange's SQL never selects
    // `*`, only queryEvents's does, so this proxy only breaks the call made
    // by partitionedSessionTokenTotals.
    const throwingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('SELECT *')) {
              throw new Error('simulated query failure')
            }
            return (Reflect.get(target, prop, receiver) as typeof target.prepare).call(target, sql)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as unknown as DatabaseSyncInstance
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const originalExitCode = process.exitCode
    process.exitCode = undefined

    await runHoldoutCommand({ since: '2026-04-15T00:00:00.000Z' }, throwingDb, configPath)

    expect(process.exitCode).toBe(1)
    expect(
      stderrSpy.mock.calls.some(
        (c) => typeof c[0] === 'string' && c[0].startsWith('sessiontrace: simulated query failure'),
      ),
    ).toBe(true)

    process.exitCode = originalExitCode
    stderrSpy.mockRestore()
  })

  it('excludes a session whose events straddle the boundary from both windows', async () => {
    ingestEvent(sample({ ts: '2026-04-10T00:00:00.000Z', sessionId: 'pre-0', toolUseId: 'pre-0-a', tokens: { input: 100, output: 20 } }), db)
    ingestEvent(sample({ ts: '2026-04-11T00:00:00.000Z', sessionId: 'pre-1', toolUseId: 'pre-1-a', tokens: { input: 100, output: 20 } }), db)
    ingestEvent(sample({ ts: '2026-04-12T00:00:00.000Z', sessionId: 'straddle', toolUseId: 'straddle-a', tokens: { input: 50, output: 10 } }), db)
    ingestEvent(sample({ ts: '2026-04-18T00:00:00.000Z', sessionId: 'straddle', toolUseId: 'straddle-b', tokens: { input: 50, output: 10 } }), db)
    ingestEvent(sample({ ts: '2026-04-20T00:00:00.000Z', sessionId: 'post-0', toolUseId: 'post-0-a', tokens: { input: 80, output: 15 } }), db)
    ingestEvent(sample({ ts: '2026-04-21T00:00:00.000Z', sessionId: 'post-1', toolUseId: 'post-1-a', tokens: { input: 80, output: 15 } }), db)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    await runHoldoutCommand({ since: '2026-04-15T00:00:00.000Z' }, db, configPath)

    const output = stdoutSpy.mock.calls.map(c => c[0]).join('')
    const controlN = Number(/Control \(before\):\s+n=(\d+)/.exec(output)?.[1])
    const treatmentN = Number(/Treatment \(after\):\s+n=(\d+)/.exec(output)?.[1])
    // 'straddle' has events on both sides of the boundary and must be
    // excluded from BOTH windows -- not split into two partial totals that
    // would inflate n and violate Welch's t-test i.i.d. assumption.
    expect(controlN).toBe(2)
    expect(treatmentN).toBe(2)
    stdoutSpy.mockRestore()
  })
})
