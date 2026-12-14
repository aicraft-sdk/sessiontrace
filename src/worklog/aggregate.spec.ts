import { describe, it, expect } from 'vitest'
import { unionMs } from './aggregate.js'

const MIN = 60_000
const r = (a: number, b: number) => ({ start: a * MIN, end: b * MIN })

describe('unionMs (wall-clock union of intervals)', () => {
  it('is 0 for no intervals', () => {
    expect(unionMs([])).toBe(0)
  })

  it('sums disjoint intervals', () => {
    expect(unionMs([r(0, 10), r(20, 25)])).toBe(15 * MIN)
  })

  it('counts an overlap once, whatever the input order', () => {
    expect(unionMs([r(20, 40), r(0, 10), r(5, 25)])).toBe(40 * MIN)
  })

  it('counts a nested interval once and merges touching ones without a gap', () => {
    expect(unionMs([r(0, 60), r(10, 20)])).toBe(60 * MIN)
    expect(unionMs([r(0, 10), r(10, 20)])).toBe(20 * MIN)
  })

  it('ignores empty or inverted intervals and does not mutate its input', () => {
    const input = [r(10, 10), r(30, 20), r(0, 5)]
    const copy = JSON.parse(JSON.stringify(input))
    expect(unionMs(input)).toBe(5 * MIN)
    expect(input).toEqual(copy)
  })
})
