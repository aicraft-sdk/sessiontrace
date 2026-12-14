import { estimateTokens } from '../context-usage.js'
import type { WasteAction, WasteFinding } from './_shared.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SettingsPatchRecommendation {
  title: string
  patch: Record<string, unknown>
  savingsTokens: number
  // Token cost of the JSON diff itself (via the shared estimateTokens from
  // context-usage.ts) — useful for the CLI to show "this diff is ~N tokens".
  patchFootprintTokens: number
}

export interface SkippedRecommendation {
  title: string
  reason: string
}

export interface SettingsAdvisorResult {
  recommendations: SettingsPatchRecommendation[]
  skipped: SkippedRecommendation[]
  totalSavingsTokens: number
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type SettingsJsonFix = Extract<WasteAction, { type: 'settings-json' }>

function settingsJsonFixOf(finding: WasteFinding): SettingsJsonFix | null {
  if (finding.fix.type === 'settings-json') return finding.fix
  if (finding.alternativeFix?.type === 'settings-json') return finding.alternativeFix
  return null
}

function deniedToolNames(patch: Record<string, unknown>): string[] {
  const permissions = patch['permissions'] as Record<string, unknown> | undefined
  const deny = permissions?.['deny']
  return Array.isArray(deny) ? deny.filter((d): d is string => typeof d === 'string') : []
}

function readAllowList(currentSettings: Record<string, unknown>): string[] {
  const permissions = currentSettings['permissions'] as Record<string, unknown> | undefined
  const allow = permissions?.['allow']
  return Array.isArray(allow) ? allow.filter((a): a is string => typeof a === 'string') : []
}

// Known limitation: this guard only inspects explicit permissions.allow
// entries. A tool that's in active-but-infrequent use outside the current
// scan window, with no explicit allow entry, has zero protection here — it
// can still be recommended for denial. No functional fix planned; disclosed
// so this doesn't get mistaken for full usage-aware coverage.
//
// A denied entry may be a wildcard (e.g. "mcp__ghost__*"). Treat it as
// "explicitly allowed" if any allow-list entry matches exactly, or — for a
// wildcard deny — starts with the wildcard's fixed prefix.
function isExplicitlyAllowed(allowList: string[], deniedEntry: string): boolean {
  if (deniedEntry.endsWith('*')) {
    const prefix = deniedEntry.slice(0, -1)
    return allowList.some(a => a.startsWith(prefix))
  }
  return allowList.includes(deniedEntry)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Mirrors readAllowList above but for skillOverrides — a separate settings
// key with its own semantics (string value per skill name, not an array).
function readSkillOverrides(currentSettings: Record<string, unknown>): Record<string, string> {
  const overrides = currentSettings['skillOverrides']
  if (!isPlainObject(overrides)) return {}
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(overrides)) {
    if (typeof value === 'string') result[name] = value
  }
  return result
}

function patchSkillOverrideNames(patch: Record<string, unknown>): string[] {
  const overrides = patch['skillOverrides']
  return isPlainObject(overrides) ? Object.keys(overrides) : []
}

// Mirrors the skillOverrides guard above, adapted for a plain boolean flag:
// disableBundledSkills has no intermediate value, so the only "deliberate
// choice" a user can make is explicitly setting it to `false` (the feature
// default already), which reads as an intentional opt-out. An unset or
// already-`true` value is safe to (re-)recommend — matching the existing
// "no-op is fine to re-recommend" convention for skillOverrides === 'off'.
function patchWantsDisableBundledSkills(patch: Record<string, unknown>): boolean {
  return patch['disableBundledSkills'] === true
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Turn already-detected WasteFindings into ranked, guarded settings.json
 * patches. Pure function — does not read or write any file; the caller
 * supplies `currentSettings` (the parsed ~/.claude/settings.json) and is
 * responsible for persisting any accepted patch via settings-writer.ts.
 */
export function buildSettingsRecommendations(
  findings: WasteFinding[],
  currentSettings: Record<string, unknown>,
): SettingsAdvisorResult {
  const allowList = readAllowList(currentSettings)
  const existingSkillOverrides = readSkillOverrides(currentSettings)
  const recommendations: SettingsPatchRecommendation[] = []
  const skipped: SkippedRecommendation[] = []

  for (const finding of findings) {
    const settingsFix = settingsJsonFixOf(finding)
    if (!settingsFix) continue

    const denied = deniedToolNames(settingsFix.patch)
    const conflictingAllow = denied.find(entry => isExplicitlyAllowed(allowList, entry))
    if (conflictingAllow) {
      skipped.push({
        title: finding.title,
        reason: `keep because "${conflictingAllow}" is explicitly allowed in current settings — never deny an in-use tool`,
      })
      continue
    }

    // CRITICAL guard (mirrors the permissions.allow guard above): never
    // silently downgrade a user's deliberate, already-non-"off"
    // skillOverrides entry. Without this, --apply-settings could clobber a
    // user's "user-invocable-only" choice down to "off" via mergeSettingsPatch's
    // same-key-overwrite semantics.
    const skillNames = patchSkillOverrideNames(settingsFix.patch)
    const conflictingOverride = skillNames.find(name => {
      const existing = existingSkillOverrides[name]
      return existing !== undefined && existing !== 'off'
    })
    if (conflictingOverride) {
      skipped.push({
        title: finding.title,
        reason: `keep because "${conflictingOverride}" already has an explicit skillOverrides entry ("${existingSkillOverrides[conflictingOverride]}") in current settings — never downgrade a deliberate override`,
      })
      continue
    }

    if (patchWantsDisableBundledSkills(settingsFix.patch) && currentSettings['disableBundledSkills'] === false) {
      skipped.push({
        title: finding.title,
        reason: `keep because disableBundledSkills is explicitly set to false in current settings — respecting a deliberate choice to keep the bundled catalogue enabled`,
      })
      continue
    }

    recommendations.push({
      title: finding.title,
      patch: settingsFix.patch,
      savingsTokens: settingsFix.savingsTokens,
      patchFootprintTokens: estimateTokens(JSON.stringify(settingsFix.patch)),
    })
  }

  recommendations.sort((a, b) => b.savingsTokens - a.savingsTokens)
  const totalSavingsTokens = recommendations.reduce((sum, r) => sum + r.savingsTokens, 0)

  return { recommendations, skipped, totalSavingsTokens }
}
