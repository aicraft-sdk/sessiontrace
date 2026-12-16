// The topbar PERIOD / PROVIDER filters reach every tab (web-js-filters.ts), not only the Token Tracker.
import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { FILTERS_JS } from './web-js-filters.js'
import { JS } from './web-js.js'

interface El { disabled: boolean; title: string; value: string }

function harness(state: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const els: Record<string, El> = { period: { disabled: false, title: '', value: '' }, provider: { disabled: false, title: '', value: '' } }
  const ctx: Record<string, unknown> = { STATE: state, Date, document: { getElementById: (id: string) => els[id] ?? null }, ...extra }
  vm.createContext(ctx)
  vm.runInContext(FILTERS_JS + '\nthis.__api = { periodStartMs, scopeSessions, syncFilterControls, applyGlobalFilter, cfSinceParam, wlSourceParam, syncPeriodFromWorklog, syncProviderFromCraftflow }', ctx)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { api: ctx['__api'] as any, els, ctx }
}

// 2026-12-16 15:30 local
const NOW = new Date(2026, 11, 16, 15, 30).getTime()
const at = (d: number, h = 12) => new Date(2026, 11, d, h).toISOString()

describe('periods', () => {
  it('start at local midnight like the tracker (week = 7 days back, month = the 1st), all has no start', () => {
    const { api } = harness({})
    expect(api.periodStartMs('today', NOW)).toBe(new Date(2026, 11, 16).getTime())
    expect(api.periodStartMs('week', NOW)).toBe(new Date(2026, 11, 9).getTime())
    expect(api.periodStartMs('30days', NOW)).toBe(new Date(2026, 10, 16).getTime())
    expect(api.periodStartMs('month', NOW)).toBe(new Date(2026, 11, 1).getTime())
    expect(api.periodStartMs('all', NOW)).toBeNull()
  })
})

describe('timeline session list', () => {
  const sessions = [
    { sessionId: 'a', lastTs: at(16) },
    { sessionId: 'cursor-b', lastTs: at(15) },
    { sessionId: 'c', lastTs: at(2) },
    { sessionId: 'cursor-d', firstTs: at(1) },
  ]
  const ids = (list: { sessionId: string }[]) => list.map((s) => s.sessionId)

  it('keeps sessions active in the period, by last activity', () => {
    expect(ids(harness({ period: 'today', provider: 'all' }).api.scopeSessions(sessions, NOW))).toEqual(['a'])
    expect(ids(harness({ period: 'week', provider: 'all' }).api.scopeSessions(sessions, NOW))).toEqual(['a', 'cursor-b'])
    expect(ids(harness({ period: 'all', provider: 'all' }).api.scopeSessions(sessions, NOW))).toEqual(['a', 'cursor-b', 'c', 'cursor-d'])
  })

  it('keeps one provider by the cursor- session id prefix', () => {
    expect(ids(harness({ period: 'all', provider: 'cursor' }).api.scopeSessions(sessions, NOW))).toEqual(['cursor-b', 'cursor-d'])
    expect(ids(harness({ period: 'month', provider: 'claude' }).api.scopeSessions(sessions, NOW))).toEqual(['a', 'c'])
  })
})

describe('controls', () => {
  it('are on for the tracker, the session list, Work Log and Craftflow', () => {
    for (const s of [{ view: 'tracker' }, { view: 'timeline', selectedSession: null }, { view: 'worklog' }, { view: 'craftflow' }]) {
      const { api, els } = harness({ period: '30days', provider: 'cursor', ...s })
      api.syncFilterControls()
      expect(els['period']!.disabled, s.view).toBe(false)
      expect(els['provider']!.disabled, s.view).toBe(false)
      expect(els['period']!.value).toBe('30days')
      expect(els['provider']!.value).toBe('cursor')
    }
  })

  it('are off, with a reason, on Settings and on one session', () => {
    for (const s of [{ view: 'settings' }, { view: 'timeline', selectedSession: 's1' }]) {
      const { api, els } = harness({ period: 'week', provider: 'all', ...s })
      api.syncFilterControls()
      expect(els['period']!.disabled).toBe(true)
      expect(els['provider']!.title).not.toBe('')
    }
  })
})

describe('Work Log and Craftflow', () => {
  it('a period change picks the matching Work Log page or Insights range', () => {
    const WL = { page: 'week', range: '30', project: 'x' }
    const h = harness({ period: 'today', provider: 'all' }, { WL })
    h.api.applyGlobalFilter('period')
    expect(WL.page).toBe('today')
    for (const [period, range] of [['week', '7'], ['30days', '30'], ['month', 'month'], ['all', 'all']]) {
      ;(h.ctx['STATE'] as Record<string, unknown>)['period'] = period
      h.api.applyGlobalFilter('period')
      expect(WL).toMatchObject({ page: 'insights', range, project: null })
    }
  })

  it('Work Log buttons set the period back where one matches, and leave it otherwise', () => {
    const WL = { page: 'insights', range: 'month' }
    const state = { period: 'week', provider: 'all' }
    const h = harness(state, { WL })
    h.api.syncPeriodFromWorklog()
    expect(state.period).toBe('month')
    WL.range = '90'
    h.api.syncPeriodFromWorklog()
    expect(state.period).toBe('month')
    WL.page = 'today'
    h.api.syncPeriodFromWorklog()
    expect(state.period).toBe('today')
  })

  it('the provider is the Work Log source and the Craftflow host, both ways', () => {
    const CF = { host: 'all' }
    const state = { period: 'week', provider: 'claude' }
    const h = harness(state, { CF })
    expect(h.api.wlSourceParam()).toBe('&source=claude')
    h.api.applyGlobalFilter('provider')
    expect(CF.host).toBe('claude-code')
    CF.host = 'unknown'
    h.api.syncProviderFromCraftflow()
    expect(state.provider).toBe('all')
    expect(h.api.wlSourceParam()).toBe('')
  })

  it('the period is a since= time for Craftflow, none for all time', () => {
    expect(decodeURIComponent(harness({ period: 'today' }).api.cfSinceParam())).toMatch(/^&since=\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
    expect(harness({ period: 'all' }).api.cfSinceParam()).toBe('')
  })
})

describe('wiring', () => {
  it('is part of the page script, before the tabs that call it', () => {
    expect(JS).toContain(FILTERS_JS)
    expect(JS.indexOf(FILTERS_JS)).toBeLessThan(JS.indexOf('EXTRA_VIEWS.worklog ='))
    expect(FILTERS_JS.includes('`')).toBe(false)
    expect(FILTERS_JS.includes('${')).toBe(false)
  })

  it('no tab disables the filters by hand any more', () => {
    expect(JS).not.toMatch(/getElementById\('(period|provider)'\)\.disabled = (true|false)/)
  })
})
