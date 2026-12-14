import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { localDayBounds, dayKey, addDays, weekStart, parseDateParam, minuteFloor } from './time.js'

let prevTz: string | undefined
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
})

const HOUR = 3_600_000

describe('worklog time', () => {
  it('normal day is 24h', () => {
    const b = localDayBounds('2026-09-30')
    expect(b.end - b.start).toBe(24 * HOUR)
    expect(b.start).toBe(new Date(2026, 8, 30).getTime())
  })

  it('2026-03-29 is 23h', () => {
    const b = localDayBounds('2026-03-29')
    expect(b.end - b.start).toBe(23 * HOUR)
  })

  it('2026-10-25 is 25h', () => {
    const b = localDayBounds('2026-10-25')
    expect(b.end - b.start).toBe(25 * HOUR)
  })

  it('weekStart(2026-10-01) is 2026-09-28', () => {
    expect(weekStart('2026-10-01')).toBe('2026-09-28')
    expect(weekStart('2026-09-28')).toBe('2026-09-28')
    expect(weekStart('2026-10-04')).toBe('2026-09-28')
  })

  it('rejects 2026-13-01 and abc', () => {
    expect(parseDateParam('2026-13-01')).toBeNull()
    expect(parseDateParam('abc')).toBeNull()
    expect(parseDateParam('2026-02-30')).toBeNull()
    expect(parseDateParam('2026-9-30')).toBeNull()
    expect(parseDateParam('2026-09-30')).toEqual({ y: 2026, m: 9, d: 30, date: '2026-09-30' })
  })

  it('minuteFloor drops seconds', () => {
    const t = Date.UTC(2026, 8, 30, 9, 20, 41, 123)
    expect(minuteFloor(t)).toBe(Date.UTC(2026, 8, 30, 9, 20, 0, 0))
  })

  it('dayKey is the local YYYY-MM-DD and addDays steps calendar days', () => {
    expect(dayKey(new Date(2026, 8, 30, 23, 59).getTime())).toBe('2026-09-30')
    expect(addDays('2026-09-30', 1)).toBe('2026-10-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
  })
})
