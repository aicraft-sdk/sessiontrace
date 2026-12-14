import { describe, it, expect } from 'vitest'
import { getSessionStatus, LIVE_THRESHOLD_MS, BURN_WINDOW_MS } from './live-sessions.js'

describe('getSessionStatus', () => {
  const now = Date.now()

  it('returns live when recent event and no stop', () => {
    expect(getSessionStatus(now - 1000, false, now)).toBe('live')
  })

  it('returns stopped when hasStop is true even if recent', () => {
    expect(getSessionStatus(now - 1000, true, now)).toBe('stopped')
  })

  it('returns idle when last event is older than threshold', () => {
    expect(getSessionStatus(now - LIVE_THRESHOLD_MS - 1, false, now)).toBe('idle')
  })

  it('returns live at exactly threshold boundary', () => {
    expect(getSessionStatus(now - LIVE_THRESHOLD_MS, false, now)).toBe('live')
  })

  it('returns idle for NaN lastTsMs', () => {
    expect(getSessionStatus(NaN, false, now)).toBe('idle')
  })

  it('returns idle when hasStop is false and event is very old', () => {
    expect(getSessionStatus(now - 60 * 60 * 1000, false, now)).toBe('idle')
  })

  it('returns live at just under threshold boundary', () => {
    // 1ms inside the window (exclusive upper bound: strictly <=)
    expect(getSessionStatus(now - LIVE_THRESHOLD_MS + 1, false, now)).toBe('live')
  })
})

describe('BURN_WINDOW_MS', () => {
  it('is 30 minutes', () => {
    expect(BURN_WINDOW_MS).toBe(30 * 60 * 1000)
  })
})

describe('LIVE_THRESHOLD_MS', () => {
  it('is 10 minutes', () => {
    expect(LIVE_THRESHOLD_MS).toBe(10 * 60 * 1000)
  })
})
