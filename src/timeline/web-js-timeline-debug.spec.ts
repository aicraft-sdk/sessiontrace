import { describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { TIMELINE_DEBUG_JS } from './web-js-timeline-debug.js'
import { escapeHtml } from '../__fixtures__/craftflow-web/render-kit.js'

// The debugger view, executed in a vm with the page globals stubbed: everything it prints from a session is escaped.
function render(data: unknown): string {
  const ctx = vm.createContext({
    escapeHtml,
    STATE: { selectedSession: 's1' },
    fmtTokens: (n: number) => String(n),
    fmtTime: (iso: string) => iso.slice(11, 19),
    fmtDate: (iso: string) => iso,
  })
  vm.runInContext(TIMELINE_DEBUG_JS, ctx)
  ;(ctx as Record<string, unknown>)['__d'] = data
  return vm.runInContext('DEBUG_DATA = __d; renderSessionDebugView()', ctx) as string
}

const T = '2026-12-15T10:00:00.000Z'
const base = {
  session: 's1', provider: 'claude', hasTranscript: true, truncated: false, window: 200000,
  calls: [{ ts: T, lane: 'main', model: 'claude-x', input: 1, cacheRead: 100, cacheWrite: 10, output: 5, context: 111, stopReason: 'max_tokens', tools: ['<b>Bash</b>'] }],
  issues: [{ ts: T, lane: 'main', kind: 'api_error', label: 'rate_limit', message: '<img src=x onerror=alert(1)>' }],
  compactions: [{ ts: T, lane: 'main', trigger: 'auto', preTokens: 100, source: 'transcript' }],
  lanes: [{ id: 'main', label: 'main agent', firstTs: T, lastTs: T, calls: 1, outputTokens: 5, peakContext: 111, errors: 1, status: null }],
  stopReasons: { max_tokens: 1 },
  summary: { calls: 1, inputTokens: 11, outputTokens: 5, cacheReadTokens: 100, peakContext: 111, apiErrors: 1, retries: 0, stopFailures: 0, toolErrors: 0, compactions: 1, subagents: 0, notifications: 0, endReason: '<x>' },
}

describe('session debugger view', () => {
  it('renders the tiles, chart, lanes, stop reasons, issues and calls, escaping session text', () => {
    const html = render(base)
    for (const part of ['Model calls', 'Context per call', 'Agents', 'Stop reasons', 'Issues (1)', 'Model calls (1)', 'dbg-bar main', 'dbg-compact', 'dbg-err']) {
      expect(html).toContain(part)
    }
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<b>Bash')
    expect(html).not.toContain('<x>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('shows a loading state for another session and an empty chart without calls', () => {
    expect(render({ ...base, session: 'other' })).toContain('Loading the debugger')
    const html = render({ ...base, calls: [], issues: [], summary: { ...base.summary, calls: 0 } })
    expect(html).toContain('Context at compaction: 100 tokens')
    expect(html).toContain('No API errors')
  })
})
