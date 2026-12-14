import { describe, it, expect } from 'vitest'
import { sessionize, activeMs, SESSION_GAP_MS, SESSION_LEAD_MS } from './sessionize.js'

const MIN = 60_000
const DAY0 = new Date(2026, 8, 30).getTime()
const DAY1 = new Date(2026, 8, 31).getTime()
const at = (h: number, m: number) => DAY0 + (h * 60 + m) * MIN

describe('sessionize', () => {
  it('single point is 5 min', () => {
    const s = sessionize([at(9, 0)], 'p', DAY0, DAY1)
    expect(s).toEqual([{ projectKey: 'p', start: at(8, 55), end: at(9, 0), points: 1 }])
    expect(activeMs(s)).toBe(5 * MIN)
  })

  it('45 min gap joins', () => {
    const s = sessionize([at(9, 0), at(9, 45)], 'p', DAY0, DAY1)
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ start: at(8, 55), end: at(9, 45), points: 2 })
  })

  it('46 min gap splits', () => {
    const s = sessionize([at(9, 0), at(9, 46)], 'p', DAY0, DAY1)
    expect(s).toHaveLength(2)
    expect(activeMs(s)).toBe(10 * MIN)
  })

  it('lead clipped at midnight (00:02 -> 2 min)', () => {
    const s = sessionize([at(0, 2)], 'p', DAY0, DAY1)
    expect(s).toEqual([{ projectKey: 'p', start: DAY0, end: at(0, 2), points: 1 }])
    expect(activeMs(s)).toBe(2 * MIN)
  })

  it('points outside day ignored', () => {
    expect(sessionize([DAY0 - MIN, DAY1, DAY1 + MIN], 'p', DAY0, DAY1)).toEqual([])
  })

  it('duplicates deduped', () => {
    const s = sessionize([at(9, 0), at(9, 0), at(9, 0)], 'p', DAY0, DAY1)
    expect(s).toHaveLength(1)
    expect(s[0]?.points).toBe(1)
  })

  it('unsorted input is sorted', () => {
    const s = sessionize([at(9, 30), at(9, 0)], 'p', DAY0, DAY1)
    expect(s).toEqual([{ projectKey: 'p', start: at(8, 55), end: at(9, 30), points: 2 }])
  })

  it('constants match Decision 7', () => {
    expect(SESSION_GAP_MS).toBe(45 * MIN)
    expect(SESSION_LEAD_MS).toBe(5 * MIN)
  })
})

function lcg(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) % 2 ** 32
    return s / 2 ** 32
  }
}

function genPoints(rnd: () => number, n: number): number[] {
  const out: number[] = []
  for (let i = 0; i < n; i++) out.push(DAY0 - 2 * 60 * MIN + Math.floor(rnd() * 28 * 60) * MIN)
  return out
}

describe('sessionize properties (200 seeded iterations)', () => {
  it('PP-1..PP-4', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const msg = `seed=${seed}`
      const rnd = lcg(seed)
      const a = genPoints(rnd, Math.floor(rnd() * 40))
      const b = genPoints(rnd, Math.floor(rnd() * 40))
      const sa = sessionize(a, 'a', DAY0, DAY1)
      const sb = sessionize(b, 'b', DAY0, DAY1)
      // PP-1 bounded and every in-day point inside exactly one session
      expect(activeMs(sa), msg).toBeGreaterThanOrEqual(0)
      expect(activeMs(sa), msg).toBeLessThanOrEqual(DAY1 - DAY0)
      for (const p of new Set(a.filter((x) => x >= DAY0 && x < DAY1))) {
        expect(sa.filter((s) => p >= s.start && p <= s.end).length, msg).toBe(1)
      }
      // PP-2 sorted, disjoint
      for (let i = 1; i < sa.length; i++) {
        expect(sa[i]!.start, msg).toBeGreaterThan(sa[i - 1]!.end)
      }
      // PP-3 monotone in points
      const extra = DAY0 + Math.floor(rnd() * 24 * 60) * MIN
      expect(activeMs(sessionize([...a, extra], 'a', DAY0, DAY1)), msg).toBeGreaterThanOrEqual(activeMs(sa))
      // PP-4 projects are independent; day total is the sum
      expect(activeMs(sessionize(a, 'a', DAY0, DAY1)), msg).toBe(activeMs(sa))
      expect(activeMs(sa) + activeMs(sb), msg).toBe(activeMs([...sa, ...sb]))
    }
  })
})
