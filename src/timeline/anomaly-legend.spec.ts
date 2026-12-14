// Phase 4 — ANOMALY_LEGEND export from anomalies.ts
// RED: ANOMALY_LEGEND is not yet exported; this test must fail first.
import { describe, it, expect } from 'vitest'
import { ANOMALY_LEGEND } from './anomalies.js'

describe('ANOMALY_LEGEND export', () => {
  it('is exported from anomalies.ts', () => {
    expect(ANOMALY_LEGEND).toBeDefined()
  })

  it('has exactly 7 entries (one per detector type)', () => {
    expect(ANOMALY_LEGEND).toHaveLength(7)
  })

  it('each entry has emoji, label, desc, and severity fields', () => {
    for (const entry of ANOMALY_LEGEND) {
      expect(entry).toHaveProperty('emoji')
      expect(entry).toHaveProperty('label')
      expect(entry).toHaveProperty('desc')
      expect(entry).toHaveProperty('severity')
    }
  })

  it('has Tool error as an error severity entry', () => {
    const toolError = ANOMALY_LEGEND.find(e => e.label === 'Tool error')
    expect(toolError).toBeDefined()
    expect(toolError?.severity).toBe('error')
  })

  it('has Mega output as an info severity entry', () => {
    const mega = ANOMALY_LEGEND.find(e => e.label === 'Mega output')
    expect(mega).toBeDefined()
    expect(mega?.severity).toBe('info')
  })
})
