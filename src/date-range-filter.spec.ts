import { describe, it, expect } from 'vitest'
import { parseDateRangeFlags } from './cli-date.js'
import { getBillingPeriodRange } from './date-range-filter.js'

describe('parseDateRangeFlags', () => {
  it('returns null when neither flag is provided', () => {
    expect(parseDateRangeFlags(undefined, undefined)).toBeNull()
  })

  it('parses a symmetric range in local time', () => {
    const range = parseDateRangeFlags('2026-04-07', '2026-04-10')
    expect(range).not.toBeNull()
    expect(range!.start.getFullYear()).toBe(2026)
    expect(range!.start.getMonth()).toBe(3)
    expect(range!.start.getDate()).toBe(7)
    expect(range!.start.getHours()).toBe(0)
    expect(range!.end.getDate()).toBe(10)
    expect(range!.end.getHours()).toBe(23)
    expect(range!.end.getMinutes()).toBe(59)
    expect(range!.end.getSeconds()).toBe(59)
  })

  it('accepts --from alone (open-ended to today 23:59:59)', () => {
    const range = parseDateRangeFlags('2026-04-01', undefined)
    expect(range).not.toBeNull()
    expect(range!.start.getDate()).toBe(1)
    expect(range!.end.getHours()).toBe(23)
  })

  it('accepts --to alone (start = epoch)', () => {
    const range = parseDateRangeFlags(undefined, '2026-04-10')
    expect(range).not.toBeNull()
    expect(range!.start.getTime()).toBe(new Date(0).getTime())
    expect(range!.end.getDate()).toBe(10)
  })

  it('throws when --from > --to', () => {
    expect(() => parseDateRangeFlags('2026-04-10', '2026-04-07'))
      .toThrow('--from must not be after --to')
  })

  it('throws on a non-ISO string', () => {
    expect(() => parseDateRangeFlags('April 7', undefined))
      .toThrow('Invalid date format')
  })

  it('throws on wrong digit count', () => {
    expect(() => parseDateRangeFlags('26-4-7', undefined))
      .toThrow('Invalid date format')
  })

  it('same day is valid (start midnight, end 23:59:59)', () => {
    const range = parseDateRangeFlags('2026-04-10', '2026-04-10')
    expect(range).not.toBeNull()
    expect(range!.start.getDate()).toBe(10)
    expect(range!.end.getDate()).toBe(10)
  })
})

describe('getBillingPeriodRange', () => {
  it('mid-cycle: today=2026-04-15, resetDay=5 → Apr 5 → May 4 (inclusive end)', () => {
    const today = new Date(2026, 3, 15) // Apr 15, 2026
    const range = getBillingPeriodRange(today, 5)
    expect(range.start.getFullYear()).toBe(2026)
    expect(range.start.getMonth()).toBe(3) // April
    expect(range.start.getDate()).toBe(5)
    expect(range.start.getHours()).toBe(0)
    expect(range.start.getMinutes()).toBe(0)
    expect(range.end.getFullYear()).toBe(2026)
    expect(range.end.getMonth()).toBe(4) // May
    expect(range.end.getDate()).toBe(4)
    expect(range.end.getHours()).toBe(23)
    expect(range.end.getMinutes()).toBe(59)
    expect(range.label).toBe('Billing period (Apr 5 → May 4)')
  })

  it('reset day matches today: today=2026-04-05, resetDay=5 → Apr 5 → May 4', () => {
    const today = new Date(2026, 3, 5) // Apr 5
    const range = getBillingPeriodRange(today, 5)
    expect(range.start.getMonth()).toBe(3)
    expect(range.start.getDate()).toBe(5)
    expect(range.end.getMonth()).toBe(4)
    expect(range.end.getDate()).toBe(4)
    expect(range.label).toBe('Billing period (Apr 5 → May 4)')
  })

  it('just before reset: today=2026-04-04, resetDay=5 → Mar 5 → Apr 4', () => {
    const today = new Date(2026, 3, 4) // Apr 4
    const range = getBillingPeriodRange(today, 5)
    expect(range.start.getMonth()).toBe(2) // March
    expect(range.start.getDate()).toBe(5)
    expect(range.end.getMonth()).toBe(3) // April
    expect(range.end.getDate()).toBe(4)
    expect(range.label).toBe('Billing period (Mar 5 → Apr 4)')
  })

  it('day-31 reset on a 30-day month: today=2026-04-30, resetDay=31 → Mar 31 → Apr 30 (capped)', () => {
    const today = new Date(2026, 3, 30) // Apr 30
    const range = getBillingPeriodRange(today, 31)
    expect(range.start.getMonth()).toBe(2) // March (has 31 days)
    expect(range.start.getDate()).toBe(31)
    // April only has 30 days, so end is capped at Apr 30
    expect(range.end.getMonth()).toBe(3) // April
    expect(range.end.getDate()).toBe(30)
    expect(range.label).toBe('Billing period (Mar 31 → Apr 30)')
  })

  it('day-29 reset on non-leap February: today=2027-02-28, resetDay=29 → Jan 29 → Feb 28 (capped)', () => {
    const today = new Date(2027, 1, 28) // Feb 28, 2027 (non-leap)
    const range = getBillingPeriodRange(today, 29)
    expect(range.start.getFullYear()).toBe(2027)
    expect(range.start.getMonth()).toBe(0) // January
    expect(range.start.getDate()).toBe(29)
    // Feb 2027 has 28 days; end is capped at Feb 28
    expect(range.end.getFullYear()).toBe(2027)
    expect(range.end.getMonth()).toBe(1) // February
    expect(range.end.getDate()).toBe(28)
    expect(range.label).toBe('Billing period (Jan 29 → Feb 28)')
  })

  it('rejects resetDay=0', () => {
    expect(() => getBillingPeriodRange(new Date(2026, 3, 15), 0))
      .toThrow('resetDay must be an integer from 1 to 31')
  })

  it('rejects resetDay=-1', () => {
    expect(() => getBillingPeriodRange(new Date(2026, 3, 15), -1))
      .toThrow('resetDay must be an integer from 1 to 31')
  })

  it('rejects resetDay=32', () => {
    expect(() => getBillingPeriodRange(new Date(2026, 3, 15), 32))
      .toThrow('resetDay must be an integer from 1 to 31')
  })

  it('rejects non-integer resetDay', () => {
    expect(() => getBillingPeriodRange(new Date(2026, 3, 15), 5.5))
      .toThrow('resetDay must be an integer from 1 to 31')
  })

  it('year wrap: today=2026-01-04 with resetDay=5 → Dec 5 2025 → Jan 4 2026', () => {
    const today = new Date(2026, 0, 4) // Jan 4, 2026
    const range = getBillingPeriodRange(today, 5)
    expect(range.start.getFullYear()).toBe(2025)
    expect(range.start.getMonth()).toBe(11) // December
    expect(range.start.getDate()).toBe(5)
    expect(range.end.getFullYear()).toBe(2026)
    expect(range.end.getMonth()).toBe(0) // January
    expect(range.end.getDate()).toBe(4)
  })
})
