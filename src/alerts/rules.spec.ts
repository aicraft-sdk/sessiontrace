/**
 * Tests for src/alerts/rules.ts
 * TDD: these tests are written FIRST; implementation follows.
 *
 * Covers:
 * 1. loadAlerts() returns [] on missing file (first run)
 * 2. addAlert() generates an ID and persists the rule
 * 3. removeAlert() returns false for unknown id, true for known
 * 4. loadAlerts() throws on corrupt JSON (schema corruption)
 * 5. Alert schema validation: missing required fields are caught by addAlert
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { writeFile, mkdir, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

// Point the module at a temp dir so tests never touch ~/.config/tokentracker
const TEST_CONFIG_DIR = join(tmpdir(), `tt-alerts-test-${Date.now()}`)
process.env['TOKENTRACKER_CONFIG_DIR'] = TEST_CONFIG_DIR

// Import AFTER env override so module picks it up
import {
  loadAlerts,
  saveAlerts,
  addAlert,
  removeAlert,
  getAlert,
  type AlertRule,
  type AlertCondition,
} from './rules.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCondition(overrides: Partial<AlertCondition> = {}): AlertCondition {
  return {
    metric: 'spend_24h',
    op: '>',
    threshold: 5,
    ...overrides,
  }
}

function makeRuleInput(overrides: Partial<Omit<AlertRule, 'id'>> = {}): Omit<AlertRule, 'id'> {
  return {
    name: 'daily-spend',
    condition: makeCondition(),
    notify: 'log',
    cooldownMins: 60,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Setup: create + clean temp dir per test
// ---------------------------------------------------------------------------

beforeEach(async () => {
  await mkdir(TEST_CONFIG_DIR, { recursive: true })
})

afterEach(async () => {
  try {
    await rm(TEST_CONFIG_DIR, { recursive: true, force: true })
  } catch {
    // ignore cleanup errors
  }
})

// ---------------------------------------------------------------------------
// Test 1: loadAlerts() returns [] on ENOENT
// ---------------------------------------------------------------------------
describe('loadAlerts', () => {
  it('returns empty array when alerts.json does not exist (first run)', () => {
    const rules = loadAlerts()
    expect(rules).toEqual([])
  })

  it('throws a descriptive error on corrupt JSON', async () => {
    const alertsPath = join(TEST_CONFIG_DIR, 'alerts.json')
    await writeFile(alertsPath, '{ bad json {{{{', 'utf-8')
    expect(() => loadAlerts()).toThrow()
  })

  it('returns an array of AlertRule objects when file has valid content', async () => {
    const rule: AlertRule = {
      id: 'abc12345',
      name: 'test',
      condition: makeCondition(),
      notify: 'log',
      cooldownMins: 30,
    }
    const alertsPath = join(TEST_CONFIG_DIR, 'alerts.json')
    await writeFile(alertsPath, JSON.stringify([rule]), 'utf-8')
    const rules = loadAlerts()
    expect(rules).toHaveLength(1)
    expect(rules[0]!.id).toBe('abc12345')
    expect(rules[0]!.name).toBe('test')
  })
})

// ---------------------------------------------------------------------------
// Test 2: addAlert() generates ID and persists
// ---------------------------------------------------------------------------
describe('addAlert', () => {
  it('generates a short UUID and returns the full AlertRule', () => {
    const rule = addAlert(makeRuleInput())
    expect(rule.id).toBeDefined()
    expect(typeof rule.id).toBe('string')
    expect(rule.id.length).toBeGreaterThan(0)
    expect(rule.id.length).toBeLessThanOrEqual(8)
    expect(rule.name).toBe('daily-spend')
    expect(rule.condition.metric).toBe('spend_24h')
    expect(rule.notify).toBe('log')
    expect(rule.cooldownMins).toBe(60)
  })

  it('persists the rule so subsequent loadAlerts returns it', () => {
    const added = addAlert(makeRuleInput({ name: 'persistent-rule' }))
    const rules = loadAlerts()
    expect(rules).toHaveLength(1)
    expect(rules[0]!.id).toBe(added.id)
    expect(rules[0]!.name).toBe('persistent-rule')
  })

  it('accumulates multiple rules across calls', () => {
    addAlert(makeRuleInput({ name: 'rule-1' }))
    addAlert(makeRuleInput({ name: 'rule-2' }))
    const rules = loadAlerts()
    expect(rules).toHaveLength(2)
    const names = rules.map(r => r.name)
    expect(names).toContain('rule-1')
    expect(names).toContain('rule-2')
  })

  it('accepts webhook notify with webhookUrl', () => {
    const rule = addAlert(makeRuleInput({
      notify: 'webhook',
      webhookUrl: 'https://example.com/hook',
    }))
    expect(rule.notify).toBe('webhook')
    expect(rule.webhookUrl).toBe('https://example.com/hook')
  })
})

// ---------------------------------------------------------------------------
// Test 3: removeAlert()
// ---------------------------------------------------------------------------
describe('removeAlert', () => {
  it('returns false when the id does not exist', () => {
    const result = removeAlert('nonexistent-id')
    expect(result).toBe(false)
  })

  it('returns true and removes the rule when the id exists', () => {
    const rule = addAlert(makeRuleInput({ name: 'to-remove' }))
    const result = removeAlert(rule.id)
    expect(result).toBe(true)
    const rules = loadAlerts()
    expect(rules).toHaveLength(0)
  })

  it('only removes the target rule when multiple rules exist', () => {
    const r1 = addAlert(makeRuleInput({ name: 'keep-me' }))
    const r2 = addAlert(makeRuleInput({ name: 'remove-me' }))
    removeAlert(r2.id)
    const rules = loadAlerts()
    expect(rules).toHaveLength(1)
    expect(rules[0]!.id).toBe(r1.id)
  })
})

// ---------------------------------------------------------------------------
// Test 4: getAlert()
// ---------------------------------------------------------------------------
describe('getAlert', () => {
  it('returns undefined for unknown id', () => {
    expect(getAlert('not-found')).toBeUndefined()
  })

  it('returns the AlertRule when it exists', () => {
    const rule = addAlert(makeRuleInput({ name: 'find-me' }))
    const found = getAlert(rule.id)
    expect(found).toBeDefined()
    expect(found!.id).toBe(rule.id)
    expect(found!.name).toBe('find-me')
  })
})

// ---------------------------------------------------------------------------
// Test 5: saveAlerts() / round-trip
// ---------------------------------------------------------------------------
describe('saveAlerts + loadAlerts round-trip', () => {
  it('persists and reloads a rule list intact', () => {
    const rules: AlertRule[] = [
      {
        id: 'aaaaaaaa',
        name: 'test-rule',
        condition: makeCondition({ metric: 'spend_hourly', threshold: 1 }),
        notify: 'desktop',
        cooldownMins: 15,
      },
    ]
    saveAlerts(rules)
    const loaded = loadAlerts()
    expect(loaded).toHaveLength(1)
    expect(loaded[0]!.id).toBe('aaaaaaaa')
    expect(loaded[0]!.condition.metric).toBe('spend_hourly')
  })
})

// ---------------------------------------------------------------------------
// Test 6: validateRule — rejects entries missing required fields (H3)
// ---------------------------------------------------------------------------
import { validateRule } from './rules.js'

describe('validateRule', () => {
  it('accepts a fully-valid AlertRule object', () => {
    const valid = {
      id: 'abc12345',
      name: 'test',
      condition: { metric: 'spend_24h', op: '>', threshold: 5 },
      notify: 'log',
      cooldownMins: 60,
    }
    expect(validateRule(valid)).toBe(true)
  })

  it('rejects an entry missing cooldownMins', () => {
    const entry = {
      id: 'abc12345',
      name: 'test',
      condition: { metric: 'spend_24h', op: '>', threshold: 5 },
      notify: 'log',
      // cooldownMins intentionally missing
    }
    expect(validateRule(entry)).toBe(false)
  })

  it('rejects an entry with non-number cooldownMins', () => {
    const entry = {
      id: 'abc12345',
      name: 'test',
      condition: { metric: 'spend_24h', op: '>', threshold: 5 },
      notify: 'log',
      cooldownMins: 'sixty', // wrong type
    }
    expect(validateRule(entry)).toBe(false)
  })

  it('rejects an entry missing condition', () => {
    const entry = {
      id: 'abc12345',
      name: 'test',
      notify: 'log',
      cooldownMins: 60,
    }
    expect(validateRule(entry)).toBe(false)
  })

  it('rejects an entry with condition missing threshold', () => {
    const entry = {
      id: 'abc12345',
      name: 'test',
      condition: { metric: 'spend_24h', op: '>' },
      notify: 'log',
      cooldownMins: 60,
    }
    expect(validateRule(entry)).toBe(false)
  })

  it('rejects null', () => {
    expect(validateRule(null)).toBe(false)
  })

  it('rejects a non-object', () => {
    expect(validateRule('string')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Test 7: loadAlerts() skips malformed entries and returns only valid ones (H3)
// ---------------------------------------------------------------------------
describe('loadAlerts with malformed entries', () => {
  it('skips entries missing cooldownMins and returns only valid entries', async () => {
    const alertsPath = join(TEST_CONFIG_DIR, 'alerts.json')
    const valid: AlertRule = {
      id: 'good0001',
      name: 'good-rule',
      condition: { metric: 'spend_24h', op: '>', threshold: 5 },
      notify: 'log',
      cooldownMins: 60,
    }
    const malformed = {
      id: 'bad00001',
      name: 'bad-rule',
      condition: { metric: 'spend_24h', op: '>', threshold: 5 },
      notify: 'log',
      // cooldownMins missing
    }
    await writeFile(alertsPath, JSON.stringify([valid, malformed]), 'utf-8')

    const stderrChunks: string[] = []
    const origWrite = process.stderr.write.bind(process.stderr)
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((...args: Parameters<typeof process.stderr.write>) => {
      stderrChunks.push(String(args[0]))
      return true
    })

    const rules = loadAlerts()
    spy.mockRestore()

    expect(rules).toHaveLength(1)
    expect(rules[0]!.id).toBe('good0001')
    // Should have warned about the malformed entry
    expect(stderrChunks.some(s => s.includes('skipping malformed alert rule'))).toBe(true)
  })

  it('returns all entries when all are valid', async () => {
    const alertsPath = join(TEST_CONFIG_DIR, 'alerts.json')
    const r1: AlertRule = {
      id: 'v000001',
      name: 'rule-1',
      condition: { metric: 'spend_24h', op: '>', threshold: 1 },
      notify: 'log',
      cooldownMins: 30,
    }
    const r2: AlertRule = {
      id: 'v000002',
      name: 'rule-2',
      condition: { metric: 'spend_hourly', op: '>', threshold: 0.5 },
      notify: 'desktop',
      cooldownMins: 15,
    }
    await writeFile(alertsPath, JSON.stringify([r1, r2]), 'utf-8')
    const rules = loadAlerts()
    expect(rules).toHaveLength(2)
  })
})
