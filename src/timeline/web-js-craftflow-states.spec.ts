import { describe, it, expect } from 'vitest'
import { agg, boot, payload } from '../__fixtures__/craftflow-web/render-kit.js'

describe('a failed load never leaves stale data under other filters, and the controls keep working', () => {
  const ok = (body: unknown) => () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
  const status = (n: number) => () => Promise.resolve({ ok: false, status: n, json: () => Promise.resolve({ error: 'bad' }) })
  const el = () => ({ textContent: '', innerHTML: '' })
  function bootWith(impl: () => Promise<unknown>) {
    const b = boot()
    b.run('fetch = __f; console.error = () => undefined; 0', { __f: impl })
    return b
  }

  it('after a 400 for new filters the old payload is dropped and the error comes with usable filter controls', async () => {
    const b = bootWith(ok(payload()))
    await b.run('EXTRA_VIEWS.craftflow.load(false)') // data for path "" / host all
    b.run('fetch = __f', { __f: status(400) })
    b.run('CF.path = ["own", "lib"]; CF.host = "cursor"')
    await b.run('EXTRA_VIEWS.craftflow.load(false)')
    expect(b.run('CF.data')).toBeNull()
    const [main, title, meta, extra] = [el(), el(), el(), el()]
    b.run('EXTRA_VIEWS.craftflow.render(__m, __t, __meta, __x)', { __m: main, __t: title, __meta: meta, __x: extra })
    expect(main.innerHTML).toContain('class="cf-error"')
    expect(main.innerHTML).toContain('HTTP 400')
    expect(main.innerHTML).toContain('id="cf-host"')
    expect(main.innerHTML).toContain('<option value="cursor" selected>')
    expect(main.innerHTML).toContain('onclick="craftflowClear()"')
    expect(main.innerHTML).toContain('own / lib')
    expect(main.innerHTML).not.toContain('By Project')
  })

  it('Clear folder filters works after a failed load and loads again', async () => {
    const b = bootWith(status(400))
    b.run('CF.path = ["bad"]')
    await b.run('EXTRA_VIEWS.craftflow.load(false)')
    b.run('fetch = __f', { __f: ok(payload()) })
    b.run('craftflowClear()')
    expect(b.run('CF.path')).toEqual([])
    await b.run('EXTRA_VIEWS.craftflow.load(false)')
    expect(b.run('CF.error')).toBeNull()
    expect(b.run('CF.data.aggregate.count')).toBe(2)
  })

  it('a failed poll for the same filters keeps the data on screen, marked as the last good data, with the error', async () => {
    const b = bootWith(ok(payload()))
    await b.run('EXTRA_VIEWS.craftflow.load(false)')
    b.run('fetch = __f', { __f: status(500) })
    await b.run('EXTRA_VIEWS.craftflow.load(true)')
    expect(b.run('CF.data.aggregate.count')).toBe(2)
    const [main, title, meta, extra] = [el(), el(), el(), el()]
    b.run('EXTRA_VIEWS.craftflow.render(__m, __t, __meta, __x)', { __m: main, __t: title, __meta: meta, __x: extra })
    expect(main.innerHTML).toContain('HTTP 500')
    expect(main.innerHTML).toContain('showing the last data that loaded')
    expect(main.innerHTML).toContain('By Project (2)')
  })

  it('a project with unusual characters is reachable: the path is encoded per segment in the hash and the fetch URL', () => {
    const { run } = boot()
    run('CF.data = __d; craftflowOpenProject(0)', { __d: payload({ projectRows: [{ project: 'a b/c&d?e#f\\g', aggregate: agg() }] }) })
    expect(run('CF.path')).toEqual(['a b', 'c&d?e#f\\g'])
    expect(run('EXTRA_VIEWS.craftflow.hash()')).toBe('#/craftflow?path=a%20b/c%26d%3Fe%23f%5Cg&host=all')
    expect(run('cfUrl()')).toBe('/api/craftflow-metrics.json?path=a%20b%2Fc%26d%3Fe%23f%5Cg&host=all')
    run('EXTRA_VIEWS.craftflow.readHash([], new URLSearchParams("path=a%20b/c%26d%3Fe%23f%5Cg"))')
    expect(run('CF.path')).toEqual(['a b', 'c&d?e#f\\g'])
  })
})

describe('shell render', () => {
  function el() {
    return { textContent: '', innerHTML: '' }
  }

  it('renders the spinner, the error and the page into the shell elements', () => {
    const { run } = boot()
    const [main, title, meta, extra] = [el(), el(), el(), el()]
    run('CF.loading = true; EXTRA_VIEWS.craftflow.render(__m, __t, __meta, __x)', { __m: main, __t: title, __meta: meta, __x: extra })
    expect(title.textContent).toBe('Craftflow')
    expect(main.innerHTML).toContain('Loading...')
    expect(extra.innerHTML).toContain('disabled')
    run('CF.loading = false; CF.error = "Could not load craftflow metrics: HTTP 500"; EXTRA_VIEWS.craftflow.render(__m, __t, __meta, __x)')
    expect(main.innerHTML).toContain('class="cf-error"')
    expect(main.innerHTML).toContain('HTTP 500')
    expect(extra.innerHTML).not.toContain('disabled')
    run('CF.error = null; CF.data = __d; EXTRA_VIEWS.craftflow.render(__m, __t, __meta, __x)', { __d: payload() })
    expect(meta.textContent).toContain('2 workflows - roots: env (1)')
    expect(main.innerHTML).toContain('By Project (2)')
  })

  it('roots source in the meta line follows the payload', () => {
    const { run } = boot()
    const [main, title, meta, extra] = [el(), el(), el(), el()]
    run('CF.data = __d; EXTRA_VIEWS.craftflow.render(__m, __t, __meta, __x)', { __d: payload({ rootsSource: 'discovered', roots: [] }), __m: main, __t: title, __meta: meta, __x: extra })
    expect(meta.textContent).toContain('roots: work log projects')
  })
})
