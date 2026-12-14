import { describe, it, expect, vi, afterEach } from 'vitest'
import { closeWorklogService, setWorklogServiceForTest } from './server-worklog.js'
import type { WorklogService } from '../worklog/service.js'

// A service whose close() throws (a persist bug) must not turn server shutdown into an unhandled rejection.
function stub(close: () => void): WorklogService {
  return {
    today: () => '2026-10-01', day: () => Promise.reject(new Error('unused')), status: () => Promise.reject(new Error('unused')),
    week: () => Promise.reject(new Error('unused')), insights: () => Promise.reject(new Error('unused')), projectKeys: () => Promise.reject(new Error('unused')),
    settled: () => Promise.resolve(), flush: () => undefined, close,
  }
}

afterEach(() => {
  setWorklogServiceForTest(null)
  vi.restoreAllMocks()
})

describe('closeWorklogService', () => {
  it('a close() that throws is logged, never an unhandled rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      setWorklogServiceForTest(stub(() => { throw new TypeError('persist bug') }))
      closeWorklogService()
      await new Promise((r) => setTimeout(r, 30))
      expect(unhandled).not.toHaveBeenCalled()
      expect(logged.mock.calls.some((a) => String(a[0]).includes('[worklog]') && String(a[0]).includes('close'))).toBe(true)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('closes the service once and forgets it', async () => {
    const close = vi.fn()
    setWorklogServiceForTest(stub(close))
    closeWorklogService()
    closeWorklogService()
    await new Promise((r) => setTimeout(r, 10))
    expect(close).toHaveBeenCalledTimes(1)
  })
})
