import { describe, it, expect } from 'vitest'
import { partialNotice } from './top.js'

describe('partialNotice', () => {
  it('is silent when liveness is complete', () => {
    expect(partialNotice(null)).toBeNull()
    expect(partialNotice({ unreadable: 0, oversize: 0 })).toBeNull()
  })
  it('names unreadable and oversize counts', () => {
    expect(partialNotice({ unreadable: 2, oversize: 0 })).toBe('Liveness partial: 2 unreadable live-capture file(s) skipped; status may be stale.')
    expect(partialNotice({ unreadable: 1, oversize: 3 })).toBe('Liveness partial: 1 unreadable, 3 oversize live-capture file(s) skipped; status may be stale.')
  })
})
