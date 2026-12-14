import { describe, expect, it } from 'vitest'
import {
  loadUsageLedgerFromString,
  parseUsageLedgerLine,
  summarizeUsageLedger,
} from './usage-ledger.js'

describe('parseUsageLedgerLine', () => {
  it('parses a valid ledger row', () => {
    const row = parseUsageLedgerLine(
      JSON.stringify({
        ts: '2026-05-04T12:00:00.000Z',
        runId: 'r1',
        provider: 'anthropic',
        auth: 'api-key',
        model: 'claude-sonnet-4-6',
        tier: 'architect',
        phase: 'planner',
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 50,
        estimatedUsdNoCache: 0.5,
        estimatedUsdActual: 0.3,
        savingsUsd: 0.2,
      }),
    )
    expect(row).not.toBeNull()
    expect(row?.phase).toBe('planner')
    expect(row?.cacheReadTokens).toBe(50)
  })

  it('rejects invalid phase', () => {
    expect(
      parseUsageLedgerLine(
        JSON.stringify({
          ts: '2026-05-04T12:00:00.000Z',
          runId: 'r1',
          provider: 'anthropic',
          auth: 'api-key',
          model: 'm',
          tier: 'routine',
          phase: 'nope',
          inputTokens: 1,
          outputTokens: 1,
          estimatedUsdNoCache: 1,
          estimatedUsdActual: 1,
          savingsUsd: 0,
        }),
      ),
    ).toBeNull()
  })

  it('accepts rows without phase (older ledgers)', () => {
    const row = parseUsageLedgerLine(
      JSON.stringify({
        ts: '2026-05-04T12:00:00.000Z',
        runId: 'r1',
        provider: 'fake',
        auth: 'api-key',
        model: 'fake-1',
        tier: 'routine',
        inputTokens: 10,
        outputTokens: 20,
        estimatedUsdNoCache: 0.01,
        estimatedUsdActual: 0.01,
        savingsUsd: 0,
      }),
    )
    expect(row).not.toBeNull()
    expect(row?.phase).toBeUndefined()
  })
})

describe('summarizeUsageLedger', () => {
  it('aggregates totals and buckets', () => {
    const { records } = loadUsageLedgerFromString(
      [
        '{"ts":"a","runId":"x","provider":"anthropic","auth":"api-key","model":"m1","tier":"routine","phase":"planner","inputTokens":1,"outputTokens":1,"estimatedUsdNoCache":2,"estimatedUsdActual":1,"savingsUsd":1}',
        '{"ts":"b","runId":"x","provider":"anthropic","auth":"api-key","model":"m1","tier":"routine","phase":"execute","inputTokens":1,"outputTokens":1,"estimatedUsdNoCache":1,"estimatedUsdActual":0.5,"savingsUsd":0.5}',
      ].join('\n'),
    )
    const r = summarizeUsageLedger(records)
    expect(r.distinctRunIds).toBe(1)
    expect(r.totalUsdActual).toBeCloseTo(1.5, 10)
    expect(r.totalUsdNoCache).toBeCloseTo(3, 10)
    expect(r.totalSavingsUsd).toBeCloseTo(1.5, 10)
    expect(r.byPhase['planner']?.rows).toBe(1)
    expect(r.byPhase['execute']?.rows).toBe(1)
    expect(r.byModel['m1']?.rows).toBe(2)
  })
})
