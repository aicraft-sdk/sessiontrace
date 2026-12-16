// A failed load says why (and, for a session too big to load, offers a recent window) instead of looking empty.
import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { LOAD_JS } from './web-js-load.js'
import { JS } from './web-js.js'

function harness(state: Record<string, unknown>) {
  const ctx: Record<string, unknown> = {
    STATE: state,
    escapeHtml: (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string),
    trackerQuery: () => '?period=week&provider=all',
    Date,
  }
  vm.createContext(ctx)
  vm.runInContext(LOAD_JS + '\nthis.__api = { httpError, loadErrorHtml, sessionEventsUrl, sessionWindowNote, loadingMessage }', ctx)
  return ctx['__api'] as {
    httpError: (what: string, r: unknown) => Promise<Error & { status: number; code: string; serverMessage: string }>
    loadErrorHtml: (err: unknown) => string
    sessionEventsUrl: (sid: string, preview: boolean) => string
    sessionWindowNote: () => string
    loadingMessage: () => string
  }
}

describe('load errors', () => {
  it('keeps the status and the server body of a failed fetch', async () => {
    const api = harness({})
    const err = await api.httpError('session', { status: 503, json: async () => ({ error: 'too big', code: 'timeline_too_large' }) })
    expect(err.status).toBe(503)
    expect(err.code).toBe('timeline_too_large')
    expect(err.serverMessage).toBe('too big')
  })

  it('copes with a failed fetch whose body is not JSON', async () => {
    const api = harness({})
    const err = await api.httpError('tracker', { status: 500, json: async () => { throw new Error('not json') } })
    expect(err.status).toBe(500)
    expect(err.code).toBe('')
  })

  it('offers a recent window for a session too big to load', () => {
    const api = harness({ view: 'timeline', selectedSession: 's1' })
    const html = api.loadErrorHtml({ status: 503, code: 'timeline_too_large', serverMessage: 'over 128 MiB' })
    expect(html).toContain('too big to open in one go')
    expect(html).toContain('data-session-window="24h"')
    expect(html).toContain('data-session-window="7d"')
    expect(html).not.toContain('No events')
  })

  it('shows the server message and a retry elsewhere', () => {
    const api = harness({ view: 'tracker' })
    const html = api.loadErrorHtml({ status: 500, code: 'tracker_load_failed', serverMessage: 'failed to load the <tracker>' })
    expect(html).toContain('data-load-retry')
    expect(html).toContain('failed to load the &lt;tracker&gt;')
  })
})

describe('session window', () => {
  it('asks for the whole session until a window is chosen', () => {
    const api = harness({ selectedSession: 's1', sessionWindow: null })
    expect(api.sessionEventsUrl('s1', true)).toBe('/api/timeline.json?outputs=preview&session=s1')
    expect(api.sessionWindowNote()).toBe('')
  })

  it('adds since= for the session the window was chosen for, and only that one', () => {
    const state = { selectedSession: 's1', sessionWindow: '24h', sessionWindowFor: 's1' }
    const api = harness(state)
    const url = api.sessionEventsUrl('s1', false)
    expect(url).toMatch(/^\/api\/timeline\.json\?session=s1&since=\d{4}-\d\d-\d\dT/)
    const since = Date.parse(decodeURIComponent(url.split('since=')[1]))
    expect(Date.now() - since).toBeGreaterThan(23 * 3600_000)
    expect(Date.now() - since).toBeLessThan(25 * 3600_000)
    expect(api.sessionWindowNote()).toContain('last 24 hours')
    state.selectedSession = 's2'
    expect(api.sessionEventsUrl('s2', true)).not.toContain('since=')
  })
})

describe('loading', () => {
  it('names what is loading', () => {
    expect(harness({ view: 'tracker', trackerSubPage: 'dashboard' }).loadingMessage()).toBe('Loading tracker…')
    expect(harness({ view: 'timeline', selectedSession: 's1' }).loadingMessage()).toBe('Loading session…')
  })

  it('shows the overlay on every foreground load, not only the first', () => {
    const body = JS.slice(JS.indexOf('async function loadAndRender'), JS.indexOf('function schedulePoll'))
    expect(body).toMatch(/if \(!isBackground\) \{\s*STATE\.loading = true/)
    expect(body).toContain('STATE.loadError = err')
    expect(JS).toContain('if (renderLoadErrorInto(main, titleEl, metaEl, extra)) return')
  })
})
