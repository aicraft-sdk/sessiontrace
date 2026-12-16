// The Context Timeline loads with tool outputs cut to a preview (`?outputs=preview`); every other caller of
// /api/timeline.json still gets whole events.
import { describe, it, expect, afterEach } from 'vitest'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import { createServer } from './server.js'
import { withOutputPreviews, OUTPUT_PREVIEW_CHARS } from './timeline-preview.js'
import type { TimelineEvent } from './types.js'

const ev = (over: Partial<TimelineEvent>): TimelineEvent =>
  ({ sessionId: 's1', timestamp: '2026-12-16T00:00:00.000Z', hookType: 'PostToolUse', toolName: 'Bash', toolUseId: 't1', ...over }) as TimelineEvent

describe('withOutputPreviews', () => {
  it('cuts long outputs, marks them, and leaves short ones and the input alone', () => {
    const long = ev({ toolOutput: 'x'.repeat(OUTPUT_PREVIEW_CHARS + 50) })
    const short = ev({ toolUseId: 't2', toolOutput: 'ok' })
    const pre = ev({ hookType: 'PreToolUse', toolInput: 'y'.repeat(2000) })
    const out = withOutputPreviews([long, short, pre])
    expect(out[0]!.toolOutput).toHaveLength(OUTPUT_PREVIEW_CHARS)
    expect(out[0]!.toolOutputTrimmed).toBe(true)
    expect(out[1]).toBe(short)
    expect(out[2]).toBe(pre)
    expect(long.toolOutput).toHaveLength(OUTPUT_PREVIEW_CHARS + 50) // the caller's events are not changed
  })

  it('keeps an error that only the cut-off part of the output reported', () => {
    const out = withOutputPreviews([ev({ toolOutput: 'a'.repeat(400) + '"is_error": true' })], 300)
    expect(out[0]!.isError).toBe(true)
    expect(withOutputPreviews([ev({ toolOutput: 'a'.repeat(400) })], 300)[0]!.isError).toBeUndefined()
  })
})

describe('/api/timeline.json?outputs=preview', () => {
  let server: Server | null = null
  afterEach(async () => {
    if (server) { server.closeAllConnections(); await new Promise<void>((r) => server!.close(() => r())); server = null }
  })

  it('sends previews only when asked', async () => {
    const big = 'z'.repeat(4000)
    const scanner = { summaries: () => [], timeline: () => [ev({ toolOutput: big })] }
    server = createServer({ scanner: scanner as never })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
    const preview = await (await fetch(`${base}/api/timeline.json?outputs=preview&session=s1`)).json()
    expect(preview[0].toolOutput).toHaveLength(OUTPUT_PREVIEW_CHARS)
    expect(preview[0].toolOutputTrimmed).toBe(true)
    const full = await (await fetch(`${base}/api/timeline.json?session=s1`)).json()
    expect(full[0].toolOutput).toBe(big)
    expect(full[0].toolOutputTrimmed).toBeUndefined()
  })
})
