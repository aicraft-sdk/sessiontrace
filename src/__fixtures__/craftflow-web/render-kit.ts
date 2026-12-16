import vm from 'node:vm'
import { CRAFTFLOW_JS } from '../../timeline/web-js-craftflow.js'
import { UI_JS } from '../../timeline/web-js-ui.js'

// Shared by the craftflow browser-script specs: payload builders and a vm context that runs CRAFTFLOW_JS with the
// shell globals stubbed (nothing here touches a DOM, the network or the file system).
export function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

export const agg = (over: Record<string, unknown> = {}) => ({
  count: 2, totalDurationSeconds: 900, meanDurationSeconds: 450, medianDurationSeconds: 450, meanReworkRate: 0.5,
  totalRemediations: 1, totalStopFailures: 2, totalAgentInvocations: 5, agentTotals: { builder: 3, reviewer: 2 }, phaseTotals: { p1: 90, p2: 3700 }, ...over,
})

export const wf = (over: Record<string, unknown> = {}) => ({
  workflowUuid: 'wf-1', project: 'own/app', pathSegments: ['own', 'app'], workflowType: 'BUILD', startTs: null, endTs: null, durationSeconds: 600,
  eventCount: 11, parseErrors: 0, agentInvocations: { builder: 2 }, agentInvocationTotal: 2, phaseSeconds: { p1: 80, p2: 90, p3: 5, p4: 4, p5: 3 },
  cleanPassCount: 1, issuesFoundCount: 1, reworkRate: 0.5, remediationCount: 1, stopFailureCount: 0, hostGuess: 'cursor', hostSource: 'explicit', hasEventLog: true, ...over,
})

export function payload(over: Record<string, unknown> = {}) {
  const w = wf()
  return {
    generatedAt: '2026-10-01T08:00:00.000Z', roots: ['/r'], rootsSource: 'env', excludeSource: 'none', missingRoots: [], excludedPaths: [],
    projectsScanned: ['own/app', 'own/lib'], projectCursorMarkers: [], diagnostics: { unreadableDirs: [], skippedFiles: [] },
    levels: [['own', 'tools'], ['app', 'lib']], aggregate: agg(), hostCounts: { 'claude-code': 1, cursor: 2, unknown: 0 },
    projectRows: [{ project: 'own/app', aggregate: agg({ count: 1 }) }, { project: 'own/lib', aggregate: agg({ count: 1 }) }],
    workflows: [w, wf({ workflowUuid: 'wf-2', project: 'own/lib' })], ...over,
  }
}

export function boot() {
  const calls: string[] = []
  const ctx = vm.createContext({
    escapeHtml, EXTRA_VIEWS: {}, STATE: { view: 'craftflow' }, console, document: {}, calls, URLSearchParams,
    render() { calls.push('render') }, setHash() { calls.push('setHash') }, loadAndRender() { calls.push('loadAndRender'); return Promise.resolve() },
    fetch: () => Promise.reject(new Error('no fetch')),
  })
  vm.runInContext(UI_JS + CRAFTFLOW_JS, ctx)
  const run = (code: string, vars: Record<string, unknown> = {}): any => { // eslint-disable-line @typescript-eslint/no-explicit-any
    Object.assign(ctx, vars)
    return vm.runInContext(code, ctx)
  }
  return { ctx, run }
}
