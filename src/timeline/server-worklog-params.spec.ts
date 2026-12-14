import { describe, it, expect } from 'vitest'
import { parseDayParams, parseWeekParams } from './server-worklog-params.js'
import { addDays, localDayBounds, weekStart } from '../worklog/time.js'

// Extreme dates are a clear 400, never a generic 500: the accepted years are 1970..2100, so the week arithmetic
// (start + 6 days) and the day bounds can never leave the range a four-digit year can express.
const q = (s: string) => new URLSearchParams(s)

describe('date years are limited to 1970..2100', () => {
  it('rejects a day or week start outside the range with a message that names the range', () => {
    for (const date of ['9999-12-31', '2101-01-01', '1969-12-31', '1900-06-01']) {
      const day = parseDayParams(q(`date=${date}`))
      expect(day).toEqual({ ok: false, error: 'date year must be between 1970 and 2100' })
      const week = parseWeekParams(q(`start=${date}`))
      expect(week).toEqual({ ok: false, error: 'start year must be between 1970 and 2100' })
    }
  })

  it('accepts the first and last day of the range, and their week arithmetic stays valid', () => {
    expect(parseDayParams(q('date=1970-01-01'))).toMatchObject({ ok: true, value: { date: '1970-01-01' } })
    expect(parseWeekParams(q('start=2100-12-31'))).toMatchObject({ ok: true, value: { start: '2100-12-31' } })
    expect(addDays(weekStart('2100-12-31'), 6)).toBe('2101-01-02')
    expect(localDayBounds('2101-01-02').end).toBeGreaterThan(localDayBounds('2101-01-02').start)
  })

  it('keeps the existing messages for malformed values', () => {
    expect(parseDayParams(q('date=2026-13-01'))).toEqual({ ok: false, error: 'date must be a valid YYYY-MM-DD' })
    expect(parseWeekParams(q('start=abc'))).toEqual({ ok: false, error: 'start must be a single valid YYYY-MM-DD' })
  })

  it('a repeated date is a 400 for day.json, like a repeated start for week.json', () => {
    for (const query of ['date=2026-09-28&date=2026-09-29', 'date=2026-09-28&date=2026-09-28', 'date=2026-09-28&date=']) {
      expect(parseDayParams(q(query)), query).toEqual({ ok: false, error: 'date must be a valid YYYY-MM-DD' })
    }
    expect(parseDayParams(q('date=2026-09-28'))).toMatchObject({ ok: true, value: { date: '2026-09-28' } })
  })
})
