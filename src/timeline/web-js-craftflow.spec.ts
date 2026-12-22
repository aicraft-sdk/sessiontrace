import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JS } from './web-js.js'
import { HTML } from './web-html.js'
import { CRAFTFLOW_JS } from './web-js-craftflow.js'
import { CRAFTFLOW_CSS } from './web-css-craftflow.js'
import { agg, boot, escapeHtml, payload, wf } from '../__fixtures__/craftflow-web/render-kit.js'

const count = (s: string, needle: string) => s.split(needle).length - 1

describe('craftflow bundle wiring', () => {
  it('JS compiles', () => {
    expect(() => new vm.Script(JS)).not.toThrow()
    expect(() => new vm.Script(CRAFTFLOW_JS)).not.toThrow()
    expect(JS).toContain('EXTRA_VIEWS.craftflow')
  })

  it('HTML has the Workflows nav item (Craftflow opens from it) and the styles', () => {
    expect(HTML).toContain('data-view="workflows"')
    expect(HTML).toContain('>Workflows<')
    expect(HTML).toContain('.ui-stats')
    expect(CRAFTFLOW_CSS).toContain('.cf-error')
  })

  it('the new files are ASCII only and the script has no backtick or placeholder', () => {
    for (const f of ['web-js-craftflow.ts', 'web-css-craftflow.ts', 'server-craftflow.ts']) {
      const text = readFileSync(join(__dirname, f), 'utf8')
      expect(/^[\x00-\x7f]*$/.test(text), f).toBe(true)
    }
    expect(CRAFTFLOW_JS.includes('`')).toBe(false)
    expect(CRAFTFLOW_JS.includes('${')).toBe(false)
  })

  it('registers the view with a 60 s poll', () => {
    const { run } = boot()
    expect(run('EXTRA_VIEWS.craftflow.pollMs()')).toBe(60000)
    expect(run('EXTRA_VIEWS.craftflow.title')).toBe('Craftflow')
  })
})

describe('page rendering', () => {
  it('8 cards with the dashboard hint texts', () => {
    const { run } = boot()
    const html = run('cfRenderPage(__d)', { __d: payload() }) as string
    expect(count(html, 'class="card ui-stat"')).toBe(8)
    expect(html).toContain('<div class="ui-stats" style="--ui-cols:4">') // 4 x 2, no card left alone on a row
    for (const label of ['Workflows', 'Total Duration', 'Mean Duration', 'Median Duration', 'Rework Rate', 'Remediations', 'Stop Failures', 'Agent Invocations']) {
      expect(html).toContain('<h3>' + label + '</h3>')
    }
    expect(html).toContain('Share of review/verify decisions that came back as issues, not clean')
    expect(html).toContain('Total number of agent dispatches across these workflows')
    expect(html).toContain('<div class="big">15.0m</div>') // 900 s total duration
    expect(html).toContain('<div class="big">50%</div>')
  })

  it('host split note and bars', () => {
    const { run } = boot()
    const html = run('cfRenderPage(__d)', { __d: payload() }) as string
    expect(html).toContain('Host split at this scope: Claude Code 1, Cursor 2, Unknown 0.')
    expect(html).toContain('<div class="ui-bar-label" title="builder">builder</div>')
    expect(html).toContain('<div class="ui-bar-value">3</div>')
    expect(html).toContain('<div class="ui-bar-value">1.0h</div>') // 3700 s of p2
    expect(html).toContain('width:100%')
  })

  it('folder selects per depth with the chosen path selected, a host select with counts and a clear button', () => {
    const { run } = boot()
    run('CF.path = ["own", "lib"]; CF.host = "cursor"')
    const html = run('cfRenderPage(__d)', { __d: payload() }) as string
    expect(count(html, '<select id="cf-level-')).toBe(2)
    expect(html).toContain('<option value="">All (level 1)</option>')
    expect(html).toContain('<option value="own" selected>own</option>')
    expect(html).toContain('<option value="lib" selected>lib</option>')
    expect(html).toContain('<option value="cursor" selected>Cursor only (2)</option>')
    expect(html).toContain('Clear folder filters')
    run('CF.path = []; CF.host = "all"')
    expect(run('cfRenderPage(__d)', { __d: payload() }) as string).not.toContain('Clear folder filters')
  })

  it('several projects show the By Project table with clickable rows', () => {
    const { run } = boot()
    const html = run('cfRenderPage(__d)', { __d: payload() }) as string
    expect(html).toContain('By Project (2)')
    expect(count(html, 'onclick="craftflowOpenProject(')).toBe(2)
    expect(html).not.toContain('Workflows in ')
  })

  it('single project shows workflows table', () => {
    const { run } = boot()
    const d = payload({ projectRows: [{ project: 'own/app', aggregate: agg({ count: 1 }) }], workflows: [wf()], levels: [['own'], ['app']] })
    const html = run('cfRenderPage(__d)', { __d: d }) as string
    expect(html).toContain('Workflows in own/app')
    expect(html).toContain('<td class="cf-mono">wf-1</td>')
    expect(html).toContain('Cursor (confirmed)')
    expect(html).toContain('p2 1.5m, p1 1.3m, p3 5s, p4 4s, +1 more') // top 4 phases by time, then the count of the rest
    expect(html).not.toContain('By Project (')
  })

  it('host labels: confirmed, inferred and unknown', () => {
    const { run } = boot()
    expect(run('cfHostLabel(__r)', { __r: wf({ hostGuess: 'claude-code', hostSource: 'inferred' }) })).toBe('Claude Code (inferred)')
    expect(run('cfHostLabel(__r)', { __r: wf({ hostGuess: 'unknown', hostSource: 'inferred' }) })).toBe('Unknown')
  })

  it('missing roots and skipped files are listed as notes', () => {
    const { run } = boot()
    const html = run('cfRenderPage(__d)', { __d: payload({ missingRoots: ['/gone'], diagnostics: { unreadableDirs: ['x'], skippedFiles: ['a', 'b'] } }) }) as string
    expect(html).toContain('Scan roots that do not exist: /gone')
    expect(html).toContain('Folders that could not be read: 1')
    expect(html).toContain('Workflow files skipped')
  })

  const fullDiag = (over: Record<string, unknown> = {}) => ({
    unreadableDirs: [], skippedFiles: [], invalidContent: [], outsideRoot: [], inaccessibleDirs: 0, linkedDirs: 0, duplicateWorkflowDirs: 0,
    unmatchedExcludes: [], dirsVisited: 10, truncated: null, ...over,
  })

  it('a truncated collection says it is incomplete, with the reason', () => {
    const { run } = boot()
    const reasons: Array<[string, string]> = [['directories', 'directory budget'], ['time', 'time budget'], ['bytes', 'read budget'], ['aborted', 'stopped']]
    for (const [reason, text] of reasons) {
      const html = run('cfRenderPage(__d)', { __d: payload({ diagnostics: fullDiag({ truncated: { reason } }) }) }) as string
      expect(html, reason).toContain('Incomplete result')
      expect(html, reason).toContain(text)
    }
    expect(run('cfRenderPage(__d)', { __d: payload({ diagnostics: fullDiag() }) }) as string).not.toContain('Incomplete result')
  })

  it('excludes that matched nothing and ignored entries are listed with their reason', () => {
    const { run } = boot()
    const d = payload({
      diagnostics: fullDiag({ unmatchedExcludes: ['/nowhere/x'] }),
      ignoredEntries: [{ source: 'env-exclude', entry: '~/old', reason: 'not an absolute path (~ is not expanded)' }, { source: 'config-roots', entry: '5', reason: 'not a string' }],
    })
    const html = run('cfRenderPage(__d)', { __d: d }) as string
    expect(html).toContain('Exclude entries that matched no folder: /nowhere/x')
    expect(html).toContain('Ignored TOKENTRACKER_CRAFTFLOW_EXCLUDE entry ~/old: not an absolute path (~ is not expanded)')
    expect(html).toContain('Ignored config craftflowMetrics.scanRoots entry 5: not a string')
  })

  it('invalid content, skipped files and not-scanned folders are separate notes with their own wording', () => {
    const { run } = boot()
    const d = payload({ diagnostics: fullDiag({ invalidContent: ['a', 'b'], skippedFiles: ['c'], outsideRoot: ['p'], inaccessibleDirs: 2, linkedDirs: 3, duplicateWorkflowDirs: 1 }) })
    const html = run('cfRenderPage(__d)', { __d: d }) as string
    expect(html).toContain('Workflow files with invalid content (non-text fields are normalized, unparseable files are left out): 2')
    expect(html).toContain('Workflow files skipped (too large, not a regular file or unreadable): 1')
    expect(html).toContain('Projects skipped because their workflows folder links outside the scan root: 1')
    expect(html).toContain('Folders without permission: 2')
    expect(html).toContain('Linked folders not followed: 3')
    expect(html).toContain('Duplicate workflow folders skipped: 1')
  })

  it('ignored entries and excludes are escaped, and a long list is cut', () => {
    const { run } = boot()
    const evil = '<img src=x onerror=alert(1)>'
    const many = Array.from({ length: 30 }, (_v, i) => ({ source: 'env-roots', entry: i === 0 ? evil : 'e' + i, reason: 'not an absolute path' }))
    const html = run('cfRenderPage(__d)', { __d: payload({ diagnostics: fullDiag({ unmatchedExcludes: [evil] }), ignoredEntries: many }) }) as string
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('and 20 more ignored entries')
  })

  it('empty state: found none, with the install link and a re-check', () => {
    const { run } = boot()
    const d = payload({ projectsScanned: [], workflows: [], projectRows: [], levels: [], aggregate: agg({ count: 0 }), rootsSource: 'discovered', projectFolders: { read: true } })
    const html = run('cfRenderPage(__d)', { __d: d }) as string
    expect(html).toContain('No Craftflow workflows found')
    expect(html).toContain('href="https://craftflow.build-loop.com/"')
    expect(html).toContain('onclick="craftflowRefresh()"')
    expect(html).not.toContain('href="#/settings"')
    expect(html).not.toContain('ui-stat')
  })

  it('empty state: not looked for while project folders are off, pointing to Settings and the config key', () => {
    const { run } = boot()
    const d = payload({ projectsScanned: [], workflows: [], projectRows: [], levels: [], aggregate: agg({ count: 0 }), rootsSource: 'discovered', projectFolders: { read: false } })
    const html = run('cfRenderPage(__d)', { __d: d }) as string
    expect(html).toContain('Craftflow workflow logs are not read yet')
    expect(html).toContain('href="https://craftflow.build-loop.com/"')
    expect(html).toContain('href="#/settings"')
    expect(html).toContain('craftflowMetrics.scanRoots')
  })

  it('empty state: Craftflow already in use in the sessions, so no install link', () => {
    const { run } = boot()
    const d = payload({ projectsScanned: [], workflows: [], projectRows: [], levels: [], aggregate: agg({ count: 0 }), rootsSource: 'discovered', projectFolders: { read: false } })
    const html = run('cfEmptyState(__d, true)', { __d: d }) as string
    expect(html).toContain('Your sessions already use Craftflow')
    expect(html).toContain('href="#/settings"')
    expect(html).not.toContain('Get Craftflow')
    const found = run('cfEmptyState(__d, true)', { __d: { ...d, projectFolders: { read: true } } }) as string
    expect(found).toContain('No Craftflow workflow logs found')
    expect(found).not.toContain('Get Craftflow')
  })

  it('escaping: nothing from the server reaches the page unescaped', () => {
    const { run } = boot()
    const evil = '<img src=x onerror=alert(1)>'
    const w = wf({ workflowUuid: evil, workflowType: evil, project: evil, phaseSeconds: { [evil]: 5 } })
    const d = payload({
      levels: [[evil]], missingRoots: [evil], hostCounts: { 'claude-code': 0, cursor: 0, unknown: 0 },
      aggregate: agg({ agentTotals: { [evil]: 2 }, phaseTotals: { [evil]: 5 } }),
      projectRows: [{ project: evil, aggregate: agg({ count: 1 }) }], workflows: [w],
    })
    for (const html of [run('cfRenderPage(__d)', { __d: d }) as string, run('cfRenderPage(__d)', { __d: { ...d, projectRows: [...d.projectRows, ...d.projectRows] } }) as string]) {
      expect(html).not.toContain('<img')
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    }
  })

  it('formatters', () => {
    const { run } = boot()
    expect([null, 12.4, 90, 5400, 90000, 200000].map((v) => run('cfFmtSeconds(__v)', { __v: v }))).toEqual(['n/a', '12s', '1.5m', '1.5h', '1.0d', '2.3d'])
    expect([null, 0, 0.456, 1].map((v) => run('cfFmtPct(__v)', { __v: v }))).toEqual(['n/a', '0%', '46%', '100%'])
  })
})

describe('hash and navigation', () => {
  it('hash round trip', () => {
    const { run } = boot()
    run('EXTRA_VIEWS.craftflow.readHash([], new URLSearchParams("path=own/ai%20craft&host=cursor"))')
    expect(run('CF.path')).toEqual(['own', 'ai craft'])
    expect(run('CF.host')).toBe('cursor')
    expect(run('EXTRA_VIEWS.craftflow.hash()')).toBe('#/craftflow?path=own/ai%20craft&host=cursor')
  })

  it('a bad host or a dot segment in the hash falls back to the defaults', () => {
    const { run } = boot()
    run('EXTRA_VIEWS.craftflow.readHash([], new URLSearchParams("path=a/../b&host=evil"))')
    expect(run('CF.path')).toEqual([])
    expect(run('CF.host')).toBe('all')
    expect(run('EXTRA_VIEWS.craftflow.hash()')).toBe('#/craftflow?path=&host=all')
  })

  it('choosing a folder level truncates deeper levels; clearing and the project click set the path', () => {
    const { run, ctx } = boot()
    run('CF.path = ["own", "app"]; craftflowSetLevel(0, "tools")')
    expect(run('CF.path')).toEqual(['tools'])
    run('craftflowSetLevel(0, "")')
    expect(run('CF.path')).toEqual([])
    run('CF.data = __d; craftflowOpenProject(1)', { __d: payload() })
    expect(run('CF.path')).toEqual(['own', 'lib'])
    run('craftflowClear()')
    expect(run('CF.path')).toEqual([])
    expect((ctx as { calls: string[] }).calls).toContain('setHash')
    expect((ctx as { calls: string[] }).calls).toContain('loadAndRender')
  })

  it('an unknown host value from the select is ignored', () => {
    const { run } = boot()
    run('craftflowSetHost("bogus")')
    expect(run('CF.host')).toBe('all')
    run('craftflowSetHost("unknown")')
    expect(run('CF.host')).toBe('unknown')
  })
})

describe('loading', () => {
  const bootWithFetch = (impl: (url: string) => Promise<unknown>) => {
    const urls: string[] = []
    const b = boot()
    b.run('fetch = __f', { __f: (u: string) => { urls.push(u); return impl(u) } })
    return { ...b, urls }
  }
  const ok = (body: unknown) => () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })

  it('fetches the URL with the encoded path and host and keeps the payload', async () => {
    const { run, urls } = bootWithFetch(ok(payload()))
    run('CF.path = ["own", "ai craft"]; CF.host = "cursor"')
    const changed = await run('EXTRA_VIEWS.craftflow.load(false)')
    expect(changed).toBe(true)
    expect(urls).toEqual(['/api/craftflow-metrics.json?path=own%2Fai%20craft&host=cursor'])
    expect(run('CF.data.aggregate.count')).toBe(2)
    expect(run('CF.error')).toBeNull()
    expect(run('CF.loading')).toBe(false)
  })

  it('an HTTP error becomes a message, never an endless spinner', async () => {
    const { run } = bootWithFetch(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) }))
    const quiet = run('console.error = () => undefined; 0')
    expect(quiet).toBe(0)
    await run('EXTRA_VIEWS.craftflow.load(false)')
    expect(run('CF.error')).toBe('Could not load craftflow metrics: HTTP 403')
    expect(run('CF.loading')).toBe(false)
  })

  it('a background poll with an unchanged payload resolves to false (no re-render)', async () => {
    const { run } = bootWithFetch(ok(payload()))
    await run('EXTRA_VIEWS.craftflow.load(false)')
    run('CF.renderedSig = cfSig()')
    expect(await run('EXTRA_VIEWS.craftflow.load(true)')).toBe(false)
    // the same data with a new generatedAt is still "unchanged"
    run('fetch = __f', { __f: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...payload(), generatedAt: '2030-01-01T00:00:00.000Z' }) }) })
    expect(await run('EXTRA_VIEWS.craftflow.load(true)')).toBe(false)
    run('fetch = __f', { __f: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload({ aggregate: agg({ count: 3 }) })) }) })
    expect(await run('EXTRA_VIEWS.craftflow.load(true)')).toBe(true)
  })

  it('a response that was superseded by a newer request is dropped', async () => {
    let release: (v: unknown) => void = () => undefined
    const slow = new Promise((r) => { release = r })
    let n = 0
    const { run } = bootWithFetch(() => {
      n += 1
      return n === 1 ? slow : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload({ aggregate: agg({ count: 99 }) })) })
    })
    run('CF.path = ["a"]')
    const first = run('EXTRA_VIEWS.craftflow.load(false)') as Promise<boolean>
    run('CF.path = ["b"]')
    await run('EXTRA_VIEWS.craftflow.load(false)')
    release({ ok: true, status: 200, json: () => Promise.resolve(payload({ aggregate: agg({ count: 1 }) })) })
    expect(await first).toBe(false)
    expect(run('CF.data.aggregate.count')).toBe(99)
  })
})

describe('short lists with "See all"', () => {
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => ['agent' + i, n - i]))
  it('panels show 8 rows and link to the full list', () => {
    const { run } = boot()
    const html = run('cfRenderPage(__d)', { __d: payload({ aggregate: agg({ agentTotals: many(12) }) }) }) as string
    expect(html).toContain('See all (12)')
    expect(html).toContain('href="#/craftflow/list/agents?path=&amp;host=all"')
    expect(html).toContain('agent7')
    expect(html).not.toContain('agent8<')
  })

  it('the list route renders every row and keeps the filters in the URL', () => {
    const { run } = boot()
    run('EXTRA_VIEWS.craftflow.readHash(["list", "agents"], new URLSearchParams("path=own&host=cursor"))')
    expect(run('EXTRA_VIEWS.craftflow.hash()')).toBe('#/craftflow/list/agents?path=own&host=cursor')
    const html = run('uiListPage(cfListDefs(__d)[CF.list])', { __d: payload({ aggregate: agg({ agentTotals: many(12) }) }) }) as string
    expect(html).toContain('agent11')
    expect(html).toContain('12 rows')
    expect(html).toContain('href="#/craftflow?path=own&amp;host=cursor"')
  })
})
