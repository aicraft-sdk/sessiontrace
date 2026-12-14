import { describe, it, expect, afterEach, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'

// Redirects the real ~/.config/tokentracker home so the call-site tests below
// (which exercise runSettingsAdvisorCommand's DEFAULT configPath — the
// production code never passes a configPath override) never touch a real
// user's filesystem. Mirrors optimize-fs.spec.ts's fake-home pattern.
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os')
  const fs = await vi.importActual<typeof import('fs')>('fs')
  const fakeHome = fs.mkdtempSync(actual.tmpdir() + '/tokentracker-optimize-cmd-home-')
  process.env['TOKENTRACKER_TEST_FAKE_HOME'] = fakeHome
  return { ...actual, homedir: () => fakeHome }
})

const FAKE_HOME_FOR_MOCK = process.env['TOKENTRACKER_TEST_FAKE_HOME']!

// Only parseAllSessions/scanAndDetect are stubbed — everything else
// (buildSettingsRecommendations, writeSettingsPatch, recordOptimizeBoundary,
// etc.) runs for real, so these tests still exercise the actual call-site
// wiring being fixed, not a fully-mocked pipeline.
vi.mock('../parser.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../parser.js')>()
  return { ...actual, parseAllSessions: vi.fn() }
})

vi.mock('../optimize.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../optimize.js')>()
  return { ...actual, scanAndDetect: vi.fn() }
})

import { runSettingsAdvisorCommand, recordOptimizeBoundaryOnApply } from './optimize.js'
import { readOptimizeBoundary, getConfigFilePath } from '../config.js'
import { parseAllSessions } from '../parser.js'
import { scanAndDetect } from '../optimize.js'

afterAll(() => {
  rmSync(FAKE_HOME_FOR_MOCK, { recursive: true, force: true })
})

const roots: string[] = []

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tokentracker-optimize-cmd-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('runSettingsAdvisorCommand — malformed settings.json (CRITICAL: must not crash)', () => {
  it('degrades cleanly with a stderr message and exitCode=1 instead of throwing', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, '{ this is not valid json')

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const originalExitCode = process.exitCode
    process.exitCode = undefined

    await expect(
      runSettingsAdvisorCommand({ period: '30days', provider: 'all' }, settingsPath),
    ).resolves.toBeUndefined()

    expect(process.exitCode).toBe(1)
    expect(stderrSpy.mock.calls.some(call =>
      typeof call[0] === 'string' &&
      call[0].includes(settingsPath) &&
      call[0].includes('invalid JSON'),
    )).toBe(true)

    process.exitCode = originalExitCode
  })

  it('never attempts a write when settings.json is malformed, even with --apply-settings', async () => {
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    const malformed = '{ "permissions": '
    writeFileSync(settingsPath, malformed)

    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const originalExitCode = process.exitCode
    process.exitCode = undefined

    await runSettingsAdvisorCommand({ period: '30days', provider: 'all', applySettings: true }, settingsPath)

    // File must remain untouched — no accidental write over a broken file,
    // and no .bak created from a state we never validated.
    const { readFileSync, existsSync } = await import('fs')
    expect(readFileSync(settingsPath, 'utf8')).toBe(malformed)
    expect(existsSync(`${settingsPath}.bak`)).toBe(false)
    expect(process.exitCode).toBe(1)

    process.exitCode = originalExitCode
  })
})

describe('recordOptimizeBoundaryOnApply', () => {
  it('records a fresh ISO timestamp and the given settingsPath, returning true', async () => {
    const root = makeRoot()
    const configPath = join(root, 'config.json')
    const settingsPath = join(root, 'settings.json')
    const before = Date.now()

    const recorded = await recordOptimizeBoundaryOnApply(settingsPath, configPath)
    expect(recorded).toBe(true)

    const boundary = await readOptimizeBoundary(configPath)
    expect(boundary?.settingsPath).toBe(settingsPath)
    expect(boundary?.ts).toBeDefined()
    const recordedMs = new Date(boundary!.ts).getTime()
    expect(recordedMs).toBeGreaterThanOrEqual(before)
    expect(recordedMs).toBeLessThanOrEqual(Date.now())
  })

  it('never throws even if the config write fails (best-effort), returning false', async () => {
    // Force saveConfig's mkdir(dirname(configPath), {recursive:true}) to
    // fail with ENOTDIR by making an intermediate path component an
    // existing FILE, not a directory. This fails before any temp file is
    // ever created, so — unlike using a bare directory as configPath,
    // which would let writeFile(`${configPath}.tmp`, ...) succeed and only
    // rename() fail, leaking an orphan `<dir>.tmp` file outside this test's
    // tracked cleanup — this approach leaves no filesystem residue at all.
    const root = makeRoot()
    const blockerFile = join(root, 'blocker')
    writeFileSync(blockerFile, 'not a directory')
    const unwritableConfigPath = join(blockerFile, 'config.json') // 'blocker' segment is a file
    await expect(recordOptimizeBoundaryOnApply('/fake/settings.json', unwritableConfigPath)).resolves.toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Call-site behavior (HIGH findings 1 + 2 from silent-failure-hunter):
// 1. A successful --apply-settings run must print visible confirmation that
//    the holdout boundary was also recorded, not just that settings.json was
//    written.
// 2. A FAILED re-record must print a visible warning (not just a
//    TOKENTRACKER_VERBOSE-gated stderr note) so a stale `last-optimize`
//    boundary is never silently used by `holdout --since last-optimize`.
// Both go through the real runSettingsAdvisorCommand call site (not a direct
// call to recordOptimizeBoundaryOnApply) since the confirmation/warning
// messages are printed at the call site, not inside the helper itself.
// ---------------------------------------------------------------------------

function fakeConfigDir(): string {
  return dirname(getConfigFilePath())
}

// Reset whatever exists at the default (mocked-home) config directory so
// each of the two tests below starts from a known, order-independent state.
function resetFakeConfigDir(): void {
  rmSync(fakeConfigDir(), { recursive: true, force: true })
}

const wasteFindingWithSettingsFix = {
  title: 'Unused WebSearch tool',
  explanation: 'WebSearch has not been used in the scan window.',
  impact: 'medium' as const,
  tokensSaved: 500,
  fix: {
    type: 'settings-json' as const,
    label: 'Deny WebSearch',
    patch: { permissions: { deny: ['WebSearch'] } },
    savingsTokens: 500,
  },
}

describe('runSettingsAdvisorCommand — boundary recording confirmation (call site)', () => {
  it('prints a stdout confirmation line when the boundary is recorded successfully', async () => {
    resetFakeConfigDir()
    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, '{}')

    vi.mocked(parseAllSessions).mockResolvedValueOnce([])
    vi.mocked(scanAndDetect).mockResolvedValueOnce({
      findings: [wasteFindingWithSettingsFix],
      costRate: 0,
      healthScore: 90,
      healthGrade: 'B',
    })

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const originalExitCode = process.exitCode
    process.exitCode = undefined

    await runSettingsAdvisorCommand({ period: '30days', provider: 'all', applySettings: true }, settingsPath)

    expect(
      stdoutSpy.mock.calls.some(
        call =>
          typeof call[0] === 'string' &&
          call[0].includes('optimize --apply-settings: recorded boundary for holdout --since last-optimize'),
      ),
    ).toBe(true)
    expect(process.exitCode).toBe(originalExitCode)

    const boundary = await readOptimizeBoundary()
    expect(boundary?.settingsPath).toBe(settingsPath)

    process.exitCode = originalExitCode
  })

  it('prints a stdout warning (and stays non-fatal) when the boundary re-record fails (ENOTDIR blocker)', async () => {
    resetFakeConfigDir()
    // Reuse the same ENOTDIR blocker-file technique as the direct
    // recordOptimizeBoundaryOnApply test above, but applied to the DEFAULT
    // (mocked-home) config directory, since the call site never passes a
    // configPath override.
    mkdirSync(dirname(fakeConfigDir()), { recursive: true })
    writeFileSync(fakeConfigDir(), 'not a directory')

    const root = makeRoot()
    const settingsPath = join(root, 'settings.json')
    writeFileSync(settingsPath, '{}')

    vi.mocked(parseAllSessions).mockResolvedValueOnce([])
    vi.mocked(scanAndDetect).mockResolvedValueOnce({
      findings: [wasteFindingWithSettingsFix],
      costRate: 0,
      healthScore: 90,
      healthGrade: 'B',
    })

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const originalExitCode = process.exitCode
    process.exitCode = undefined

    await expect(
      runSettingsAdvisorCommand({ period: '30days', provider: 'all', applySettings: true }, settingsPath),
    ).resolves.toBeUndefined()

    expect(
      stdoutSpy.mock.calls.some(
        call =>
          typeof call[0] === 'string' &&
          call[0].includes('optimize --apply-settings: warning: could not update the holdout boundary') &&
          call[0].includes('may use a stale reference from an earlier run'),
      ),
    ).toBe(true)
    // Non-fatal: the settings write already succeeded, so exit code must be
    // unaffected by the boundary-recording failure.
    expect(process.exitCode).toBe(originalExitCode)

    resetFakeConfigDir()
    process.exitCode = originalExitCode
  })
})
