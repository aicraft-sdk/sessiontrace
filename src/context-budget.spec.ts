import { describe, expect, it, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { estimateContextBudget } from './context-budget.js'
import { estimateTokens } from './token-constants.js'
import { formatTokens } from './format.js'

// ---------------------------------------------------------------------------
// HIGH finding (reviewer/silent-failure-hunter, Thread D REM-FIX round 1):
// estimateContextBudget()'s reconciled skills-sizing (real SKILL.md content
// via estimateTokens(), replacing the old flat SKILL_FRONTMATTER_TOKENS=80
// estimate) is consumed with no explicit override by dashboard/index.tsx:138
// and rendered directly in dashboard/projects-panel.tsx:46's "overhead"
// column — a real magnitude shift with zero prior test coverage of the
// rendered numbers. This is a disclosure/coverage gap, not a defect in the
// reconciliation — the fixture-delta approach below stays hermetic (immune
// to whatever skills happen to exist in the real ~/.claude/skills on the
// machine running the test) by comparing WITH vs WITHOUT the fixture skill,
// rather than asserting an absolute total.
// ---------------------------------------------------------------------------

const roots: string[] = []

function makeProjectDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-context-budget-'))
  roots.push(dir)
  return dir
}

// A representative SKILL.md — realistic frontmatter + body length, not a
// one-line stub, so the token delta is unambiguously larger than the old
// flat 80-token estimate.
const FIXTURE_SKILL_MD = `---
name: representative-fixture-skill
description: A representative fixture skill used to lock in dashboard "overhead" rendering after the context-budget.ts / context-usage.ts constant reconciliation.
---

# Representative Fixture Skill

This fixture stands in for a real SKILL.md file with realistic body length so
the reconciled full-content token counting is exercised end to end, from
estimateContextBudget() through to the formatTokens() call the dashboard's
"By Project" panel uses for its "overhead" column.

## Section One

${'Representative body content to push this fixture past the old flat 80-token-per-skill estimate. '.repeat(20)}

## Section Two

${'A second section, so the fixture is unambiguously realistic rather than a trivial stub. '.repeat(10)}
`

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('estimateContextBudget — skills sizing feeds the dashboard "overhead" column with sane, real-content-driven numbers', () => {
  it('counts a representative SKILL.md by real content size (estimateTokens), not the old flat 80-token estimate', async () => {
    const projectPath = makeProjectDir()
    const skillDir = path.join(projectPath, '.claude', 'skills', 'representative-fixture-skill')
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), FIXTURE_SKILL_MD, 'utf-8')

    // Baseline: no project path at all (isolates whatever this machine's
    // real ~/.claude/skills contributes, without our fixture).
    const baseline = await estimateContextBudget(undefined)
    // With fixture: same call, plus our known project-level skill.
    const withFixture = await estimateContextBudget(projectPath)

    const expectedFixtureTokens = estimateTokens(FIXTURE_SKILL_MD)
    const skillsTokenDelta = withFixture.skills.tokens - baseline.skills.tokens
    const skillsCountDelta = withFixture.skills.count - baseline.skills.count

    // Hermetic against whatever real skills exist on the test machine: the
    // fixture's own contribution is measured by delta, not by an absolute
    // total. A flat 80-token estimate would put this delta at 80 regardless
    // of content size — the reconciled behavior must track real content size.
    expect(skillsCountDelta).toBe(1)
    expect(skillsTokenDelta).toBe(expectedFixtureTokens)
    expect(skillsTokenDelta).toBeGreaterThan(80) // sane: far past the old flat estimate

    // total must actually incorporate the skills contribution (wiring check
    // for dashboard/index.tsx:138's caller) — not silently dropped.
    const totalDelta = withFixture.total - baseline.total
    expect(totalDelta).toBe(skillsTokenDelta)

    // Locks in the literal string dashboard/projects-panel.tsx:46 renders in
    // the "overhead" column for this budget — a real, non-empty, sane value.
    const renderedOverhead = formatTokens(withFixture.total)
    expect(renderedOverhead).toMatch(/^\d+(\.\d)?[KM]?$/)
    expect(renderedOverhead).not.toBe('0')
  })
})
