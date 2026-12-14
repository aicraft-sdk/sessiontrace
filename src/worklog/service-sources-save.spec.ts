import { describe, it, expect, vi } from 'vitest'
import { fixtureDeps } from '../__fixtures__/worklog/fixture-deps.js'

// saveIndex is replaced so a failure that is not a filesystem error can be injected.
const failure = vi.hoisted(() => ({ error: null as Error | null }))
vi.mock('./index-cache.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./index-cache.js')>()
  return { ...real, saveIndex: (...args: Parameters<typeof real.saveIndex>) => { if (failure.error) throw failure.error; return real.saveIndex(...args) } }
})

import { createSourceCollector } from './service-sources.js'

const DAY = { start: new Date(2026, 8, 30).getTime(), end: new Date(2026, 9, 1).getTime() }

describe('index save failures', () => {
  it('a filesystem error is logged once and swallowed, anything else is a bug and propagates from flush()', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const c = createSourceCollector(fixtureDeps(), { background: false })
    await c.collect(DAY)
    failure.error = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    expect(() => c.flush()).not.toThrow()
    expect(err.mock.calls.filter((a) => String(a[0]).includes('index cache could not be saved (ENOSPC)'))).toHaveLength(1)

    failure.error = new TypeError('not an fs error')
    await c.collect({ start: DAY.start - 86_400_000, end: DAY.start }) // marks the index dirty again
    expect(() => c.flush()).toThrow(TypeError)
    failure.error = null
    await c.settled()
    err.mockRestore()
  })

  it('the debounce timer never lets a save failure escape as an uncaught exception', async () => {
    vi.useFakeTimers()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      failure.error = new TypeError('timer path')
      const c = createSourceCollector(fixtureDeps(), { background: false })
      await c.collect(DAY)
      expect(() => vi.advanceTimersByTime(2500)).not.toThrow()
      expect(err.mock.calls.some((a) => String(a[0]).includes('index cache save failed'))).toBe(true)
    } finally {
      failure.error = null
      err.mockRestore()
      vi.useRealTimers()
    }
  })

  it('close() whose last save throws still ends the background work: it propagates once, then close() is a no-op', async () => {
    const c = createSourceCollector(fixtureDeps(), { background: false })
    await c.collect(DAY) // dirty index
    failure.error = new TypeError('persist bug')
    expect(() => c.close()).toThrow(TypeError)
    // Still failing: a second close must not save (and throw) again, because the first one ended the work in a finally.
    expect(() => c.close()).not.toThrow()
    expect(() => c.flush()).not.toThrow()
    failure.error = null
    await c.settled()
  })
})
