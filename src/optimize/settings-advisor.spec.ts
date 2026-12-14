import { describe, it, expect } from 'vitest'
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, utimesSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { vi } from 'vitest'

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os')
  const fs = await vi.importActual<typeof import('fs')>('fs')
  const fakeHome = fs.mkdtempSync(actual.tmpdir() + '/tokentracker-settings-advisor-home-')
  fs.mkdirSync(fakeHome + '/.claude', { recursive: true })
  process.env['TOKENTRACKER_TEST_FAKE_HOME'] = fakeHome
  return { ...actual, homedir: () => fakeHome }
})

const FAKE_HOME = process.env['TOKENTRACKER_TEST_FAKE_HOME']!

import { detectGhostSkills, detectUnusedMcp, detectUnusedBundledSkills } from './waste.js'
import type { WasteFinding } from './_shared.js'
import { buildSettingsRecommendations } from './settings-advisor.js'

function writeFixture(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function touchOld(path: string, daysAgo: number): void {
  const past = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000)
  utimesSync(path, past, past)
}

// ============================================================================
// Pure-function behavior against hand-built findings
// ============================================================================

describe('buildSettingsRecommendations (pure)', () => {
  it('emits a ranked recommendation for a settings-json fix', () => {
    const finding: WasteFinding = {
      title: '2 skills you never use',
      explanation: 'ghost-a, ghost-b',
      impact: 'medium',
      tokensSaved: 160,
      fix: { type: 'command', label: 'Archive:', text: 'mv ...' },
      alternativeFix: {
        type: 'settings-json',
        label: 'Or disable via settings.json:',
        patch: { skillOverrides: { 'ghost-a': 'off', 'ghost-b': 'off' } },
        savingsTokens: 160,
      },
    }

    const result = buildSettingsRecommendations([finding], {})

    expect(result.recommendations).toHaveLength(1)
    expect(result.recommendations[0].patch).toEqual({ skillOverrides: { 'ghost-a': 'off', 'ghost-b': 'off' } })
    expect(result.recommendations[0].savingsTokens).toBe(160)
    expect(result.totalSavingsTokens).toBe(160)
    expect(result.skipped).toEqual([])
  })

  it('ranks recommendations by savingsTokens descending', () => {
    const small: WasteFinding = {
      title: 'small',
      explanation: '',
      impact: 'low',
      tokensSaved: 80,
      fix: { type: 'command', label: 'x', text: 'x' },
      alternativeFix: { type: 'settings-json', label: 'x', patch: { skillOverrides: { a: 'off' } }, savingsTokens: 80 },
    }
    const big: WasteFinding = {
      title: 'big',
      explanation: '',
      impact: 'high',
      tokensSaved: 2000,
      fix: { type: 'command', label: 'x', text: 'x' },
      alternativeFix: { type: 'settings-json', label: 'x', patch: { permissions: { deny: ['mcp__ghost__*'] } }, savingsTokens: 2000 },
    }

    const result = buildSettingsRecommendations([small, big], {})

    expect(result.recommendations.map(r => r.title)).toEqual(['big', 'small'])
    expect(result.totalSavingsTokens).toBe(2080)
  })

  it('never recommends denying a tool explicitly allowed in current settings', () => {
    const finding: WasteFinding = {
      title: '1 MCP server configured but never used',
      explanation: 'ghost-server',
      impact: 'medium',
      tokensSaved: 2000,
      fix: { type: 'command', label: 'Remove:', text: 'claude mcp remove ghost-server' },
      alternativeFix: {
        type: 'settings-json',
        label: 'Or deny via settings.json:',
        patch: { permissions: { deny: ['mcp__ghost-server__*'] } },
        savingsTokens: 2000,
      },
    }
    const currentSettings = { permissions: { allow: ['mcp__ghost-server__lookup'] } }

    const result = buildSettingsRecommendations([finding], currentSettings)

    expect(result.recommendations).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].reason).toMatch(/never deny an in-use tool/)
  })

  it('never downgrades a pre-existing non-off skillOverrides entry (CRITICAL: guard must cover skillOverrides patches, not just permissions.deny)', () => {
    const finding: WasteFinding = {
      title: '1 skill you never use',
      explanation: 'my-skill',
      impact: 'medium',
      tokensSaved: 80,
      fix: { type: 'command', label: 'Archive:', text: 'mv ...' },
      alternativeFix: {
        type: 'settings-json',
        label: 'Or disable via settings.json:',
        patch: { skillOverrides: { 'my-skill': 'off' } },
        savingsTokens: 80,
      },
    }
    const currentSettings = { skillOverrides: { 'my-skill': 'user-invocable-only' } }

    const result = buildSettingsRecommendations([finding], currentSettings)

    expect(result.recommendations).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].reason).toMatch(/already has an explicit skillOverrides entry/)
  })

  it('still recommends downgrading a pre-existing "off" skillOverrides entry (no-op is fine to re-recommend)', () => {
    const finding: WasteFinding = {
      title: '1 skill you never use',
      explanation: 'my-skill',
      impact: 'medium',
      tokensSaved: 80,
      fix: { type: 'command', label: 'Archive:', text: 'mv ...' },
      alternativeFix: {
        type: 'settings-json',
        label: 'Or disable via settings.json:',
        patch: { skillOverrides: { 'my-skill': 'off' } },
        savingsTokens: 80,
      },
    }
    const currentSettings = { skillOverrides: { 'my-skill': 'off' } }

    const result = buildSettingsRecommendations([finding], currentSettings)

    expect(result.recommendations).toHaveLength(1)
    expect(result.skipped).toEqual([])
  })

  it('never recommends disableBundledSkills when the user explicitly set it to false', () => {
    const finding: WasteFinding = {
      title: 'Bundled skills never used this period',
      explanation: 'no bundled skills invoked',
      impact: 'medium',
      tokensSaved: 3000,
      fix: {
        type: 'settings-json',
        label: 'Disable the bundled skill catalogue via settings.json:',
        patch: { disableBundledSkills: true },
        savingsTokens: 3000,
      },
    }
    const currentSettings = { disableBundledSkills: false }

    const result = buildSettingsRecommendations([finding], currentSettings)

    expect(result.recommendations).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].reason).toMatch(/explicitly set to false/)
  })

  it('still recommends disableBundledSkills when currently unset or already true (no-op is fine to re-recommend)', () => {
    const finding: WasteFinding = {
      title: 'Bundled skills never used this period',
      explanation: 'no bundled skills invoked',
      impact: 'medium',
      tokensSaved: 3000,
      fix: {
        type: 'settings-json',
        label: 'Disable the bundled skill catalogue via settings.json:',
        patch: { disableBundledSkills: true },
        savingsTokens: 3000,
      },
    }

    expect(buildSettingsRecommendations([finding], {}).recommendations).toHaveLength(1)
    expect(buildSettingsRecommendations([finding], { disableBundledSkills: true }).recommendations).toHaveLength(1)
  })

  it('ignores findings with no settings-json fix (fix or alternativeFix)', () => {
    const finding: WasteFinding = {
      title: 'bash bloat',
      explanation: '',
      impact: 'medium',
      tokensSaved: 500,
      fix: { type: 'paste', label: 'x', text: 'export BASH_MAX_OUTPUT_LENGTH=15000' },
    }
    const result = buildSettingsRecommendations([finding], {})
    expect(result.recommendations).toEqual([])
    expect(result.totalSavingsTokens).toBe(0)
  })

  it('computes patchFootprintTokens via the shared estimateTokens function', () => {
    const patch = { skillOverrides: { 'ghost-a': 'off' } }
    const finding: WasteFinding = {
      title: 'ghost skill',
      explanation: '',
      impact: 'low',
      tokensSaved: 80,
      fix: { type: 'command', label: 'x', text: 'x' },
      alternativeFix: { type: 'settings-json', label: 'x', patch, savingsTokens: 80 },
    }
    const result = buildSettingsRecommendations([finding], {})
    const expected = Math.ceil(JSON.stringify(patch).length / 4)
    expect(result.recommendations[0].patchFootprintTokens).toBe(expected)
  })
})

// ============================================================================
// End-to-end against a fixture ~/.claude-shaped tree, real detectors
// ============================================================================

describe('settings-json alternativeFix emitted by real detectors (fixture ~/.claude tree)', () => {
  it('detectGhostSkills emits a skillOverrides alternativeFix consumed by the advisor', async () => {
    writeFixture(join(FAKE_HOME, '.claude', 'skills', 'ghost-skill', 'SKILL.md'), '# Ghost\n')

    const finding = await detectGhostSkills([])
    expect(finding).not.toBeNull()
    expect(finding!.alternativeFix).toEqual({
      type: 'settings-json',
      label: expect.any(String),
      patch: { skillOverrides: { 'ghost-skill': 'off' } },
      savingsTokens: finding!.tokensSaved,
    })

    const result = buildSettingsRecommendations([finding!], {})
    expect(result.recommendations[0].patch).toEqual({ skillOverrides: { 'ghost-skill': 'off' } })
    expect(result.totalSavingsTokens).toBe(finding!.tokensSaved)
  })

  it('detectUnusedMcp keeps its command fix and adds a permissions.deny alternativeFix', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tokentracker-settings-advisor-project-'))
    try {
      writeFixture(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { 'ghost-server': { command: 'x' } } }))
      touchOld(join(root, '.mcp.json'), 30)

      const finding = await detectUnusedMcp([], [], new Set([root]))
      expect(finding).not.toBeNull()
      expect(finding!.fix.type).toBe('command')
      expect(finding!.alternativeFix).toEqual({
        type: 'settings-json',
        label: expect.any(String),
        patch: { permissions: { deny: ['mcp__ghost-server__*'] } },
        savingsTokens: finding!.tokensSaved,
      })

      const result = buildSettingsRecommendations([finding!], {})
      expect(result.recommendations[0].patch).toEqual({ permissions: { deny: ['mcp__ghost-server__*'] } })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('detectUnusedBundledSkills recommends disableBundledSkills when every invoked skill resolves to a custom skill, corroborated across 2 distinct sessions', async () => {
    writeFixture(join(FAKE_HOME, '.claude', 'skills', 'my-skill', 'SKILL.md'), '# Mine\n')

    const calls = [
      { name: 'Skill', input: { skill: 'my-skill' }, sessionId: 's1', project: 'p1' },
      { name: 'Skill', input: { skill: 'my-skill' }, sessionId: 's2', project: 'p1' },
    ]
    const finding = await detectUnusedBundledSkills(calls)
    expect(finding).not.toBeNull()
    expect(finding!.fix).toEqual({
      type: 'settings-json',
      label: expect.any(String),
      patch: { disableBundledSkills: true },
      savingsTokens: finding!.tokensSaved,
    })

    const result = buildSettingsRecommendations([finding!], {})
    expect(result.recommendations[0].patch).toEqual({ disableBundledSkills: true })
    expect(result.totalSavingsTokens).toBe(finding!.tokensSaved)
  })

  it('detectUnusedBundledSkills returns null when only a single session provides evidence (too weak for an all-or-nothing catalogue-wide recommendation)', async () => {
    writeFixture(join(FAKE_HOME, '.claude', 'skills', 'my-skill', 'SKILL.md'), '# Mine\n')

    const calls = [
      { name: 'Skill', input: { skill: 'my-skill' }, sessionId: 's1', project: 'p1' },
    ]
    const finding = await detectUnusedBundledSkills(calls)
    expect(finding).toBeNull()
  })

  it('detectUnusedBundledSkills returns null when a non-custom (bundled/plugin) skill was invoked, even with 2-session evidence', async () => {
    writeFixture(join(FAKE_HOME, '.claude', 'skills', 'my-skill', 'SKILL.md'), '# Mine\n')

    const calls = [
      { name: 'Skill', input: { skill: 'my-skill' }, sessionId: 's1', project: 'p1' },
      { name: 'Skill', input: { skill: 'dataviz' }, sessionId: 's2', project: 'p1' },
    ]
    const finding = await detectUnusedBundledSkills(calls)
    expect(finding).toBeNull()
  })

  it('detectUnusedBundledSkills returns null when there are no Skill invocations (no evidence either way)', async () => {
    const finding = await detectUnusedBundledSkills([])
    expect(finding).toBeNull()
  })

  it('detectUnusedBundledSkills does NOT recommend disabling when the sole invoked skill resolves to a symlinked skill directory (mirrors real bundled-skill vendoring via symlink, e.g. "harden")', async () => {
    const realSkillDir = mkdtempSync(join(tmpdir(), 'tokentracker-real-skill-'))
    writeFixture(join(realSkillDir, 'SKILL.md'), '# Harden\n')
    mkdirSync(join(FAKE_HOME, '.claude', 'skills'), { recursive: true })
    symlinkSync(realSkillDir, join(FAKE_HOME, '.claude', 'skills', 'harden'))

    const calls = [
      { name: 'Skill', input: { skill: 'harden' }, sessionId: 's1', project: 'p1' },
      { name: 'Skill', input: { skill: 'harden' }, sessionId: 's2', project: 'p1' },
    ]
    const finding = await detectUnusedBundledSkills(calls)
    expect(finding).toBeNull()
  })
})
