import { describe, it, expect } from 'vitest'
import { buildSpendHistory, type DayCost } from './app-history.js'

const d = (date: string, cost: number, estimatedCost = 0): DayCost => ({ date, cost, estimatedCost })

describe('buildSpendHistory', () => {
  const now = new Date('2026-12-10T15:00:00Z')

  it('zero-fills the last 7 days, oldest first, and totals them', () => {
    const h = buildSpendHistory([d('2026-12-10', 4), d('2026-12-08', 2), d('2026-12-01', 99)], now)
    expect(h.week.days.map((x) => x.date)).toEqual(['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'])
    expect(h.week.days.map((x) => x.cost)).toEqual([0, 0, 0, 0, 2, 0, 4])
    expect(h.week.cost).toBe(6)
  })

  it('compares this month with last month up to the same day', () => {
    const h = buildSpendHistory([
      d('2026-12-01', 5, 1), d('2026-12-10', 5),
      d('2026-11-03', 10), d('2026-11-10', 10), d('2026-11-11', 100), d('2026-10-05', 1000),
    ], now)
    expect(h.month).toEqual({ cost: 10, estimatedCost: 1, previousCost: 120, previousToDate: 20 })
  })

  it('January looks back to December of the year before', () => {
    const h = buildSpendHistory([d('2025-12-30', 7), d('2026-01-02', 3)], new Date('2026-01-05T00:00:00Z'))
    expect(h.month).toEqual({ cost: 3, estimatedCost: 0, previousCost: 7, previousToDate: 0 })
    expect(h.week.days[0]?.date).toBe('2025-12-30')
  })

  it('no data is all zeros', () => {
    const h = buildSpendHistory([], now)
    expect(h.week.cost).toBe(0)
    expect(h.month).toEqual({ cost: 0, estimatedCost: 0, previousCost: 0, previousToDate: 0 })
  })
})
