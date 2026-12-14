import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { JS } from './web-js.js'

const LINE_CAP = 500

function lineCount(file: string): number {
  return readFileSync(join(__dirname, file), 'utf8').split('\n').length
}

describe('web shell: extra-view registry', () => {
  it('full JS compiles', () => {
    expect(() => new vm.Script(JS)).not.toThrow()
  })

  it('EXTRA_VIEWS registry exists before router', () => {
    expect(JS.indexOf('const EXTRA_VIEWS = Object.create(null)')).toBeGreaterThan(-1)
    expect(JS.indexOf('const EXTRA_VIEWS')).toBeLessThan(JS.indexOf('function readHash'))
  })

  it('readHash delegates', () => {
    expect(JS).toContain('EXTRA_VIEWS[segments[0]]')
  })

  it('render delegates', () => {
    expect(JS).toContain('EXTRA_VIEWS[STATE.view].render(')
  })

  it('loadAndRender delegates before the tracker overlay', () => {
    const body = JS.slice(JS.indexOf('async function loadAndRender'), JS.indexOf('function schedulePoll'))
    expect(body).toContain('EXTRA_VIEWS[STATE.view].load(')
    const delegate = body.indexOf('EXTRA_VIEWS[STATE.view]')
    expect(delegate).toBeGreaterThan(-1)
    expect(delegate).toBeLessThan(body.indexOf('const hasData'))
    expect(delegate).toBeLessThan(body.indexOf('openParseProgressStream()'))
  })

  it('schedulePoll delegates', () => {
    expect(JS).toContain('EXTRA_VIEWS[STATE.view].pollMs(')
  })

  it('setHash delegates', () => {
    expect(JS).toContain('EXTRA_VIEWS[STATE.view].hash()')
  })

  it('nav items handle Enter and Space via keydown', () => {
    expect(JS).toMatch(/addEventListener\('keydown'/)
    expect(JS).toContain("e.key === 'Enter'")
    expect(JS).toContain("e.key === ' '")
  })

  it('moved shell functions are still present in the bundle', () => {
    for (const name of ['renderProgressBar', 'renderLoadingOverlay', 'toggleAnomalyLegend', 'fetchAndRenderValidateBadge', 'openParseProgressStream']) {
      expect(JS).toContain('function ' + name)
    }
    expect(JS).toContain('const ANOMALY_LEGEND_BROWSER')
    expect(JS).toContain('let _parseEs')
  })
})

// Run the real bundle in a vm context with a minimal stubbed browser so the
// router functions can be exercised behaviorally.
function bootShell(hash: string) {
  const el = () => ({
    addEventListener() {}, classList: { toggle() {}, add() {}, remove() {} },
    dataset: {}, style: {}, innerHTML: '', textContent: '', disabled: false, value: '',
    querySelector: () => null, querySelectorAll: () => [],
  })
  const sandbox: Record<string, unknown> = {
    location: { hash },
    document: {
      addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
      getElementById: () => el(), createElement: el,
    },
    window: { addEventListener() {} },
    fetch: () => Promise.reject(new Error('no network in test')),
    setTimeout: () => 0, clearTimeout() {}, console,
    URLSearchParams, encodeURIComponent, decodeURIComponent,
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(JS, ctx)
  const run = (code: string) => vm.runInContext(code, ctx)
  return { run, loc: sandbox.location as { hash: string } }
}

describe('web shell: registry lookup ignores Object.prototype keys', () => {
  const PROTO_KEYS = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__defineGetter__']

  for (const key of PROTO_KEYS) {
    it('#/' + key + ' falls back to the tracker view without throwing', () => {
      const { run } = bootShell('#/' + key)
      expect(() => run('readHash()')).not.toThrow()
      expect(run('STATE.view')).toBe('tracker')
    })
  }

  it('a registered extra view is still routed by its hash segment', () => {
    const { run } = bootShell('#/fake/a/b?x=1')
    run(`EXTRA_VIEWS.fake = { title: 'Fake', readHash(segs, params) { globalThis.__seen = segs.join('/') + '|' + params.get('x') }, hash() { return '#/fake' }, load() { return Promise.resolve() }, render() {}, pollMs() { return 1234 } }`)
    run('readHash()')
    expect(run('STATE.view')).toBe('fake')
    expect(run('globalThis.__seen')).toBe('a/b|1')
  })

  it('setHash and schedulePoll do not take the extra-view branch for non-registered views', () => {
    const { run, loc } = bootShell('#/tracker')
    run(`EXTRA_VIEWS.fake = { hash() { return '#/fake' }, pollMs() { return 1234 } }`)
    for (const key of PROTO_KEYS) {
      run(`STATE.view = ${JSON.stringify(key)}`)
      expect(() => run('setHash()')).not.toThrow()
      expect(loc.hash).toBe('#/timeline')
      expect(() => run('schedulePoll()')).not.toThrow()
    }
    run(`STATE.view = 'fake'`)
    run('setHash()')
    expect(loc.hash).toBe('#/fake')
  })
})

describe('shell files stay under the line cap', () => {
  it('web-js.ts under cap', () => {
    expect(lineCount('web-js.ts')).toBeLessThanOrEqual(LINE_CAP)
  })
  it('server.ts under cap', () => {
    expect(lineCount('server.ts')).toBeLessThanOrEqual(LINE_CAP)
  })
})
