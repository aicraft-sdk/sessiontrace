// Phase parse-progress — content-assertion specs
// Verify that browser JS/CSS string literals contain the EventSource + progress-bar constructs.
import { describe, it, expect } from 'vitest'
import { JS } from './web-js.js'
import { CSS } from './web-css.js'

describe('parse-progress EventSource (web-js.ts)', () => {
  it('STATE contains parsePercent field', () => {
    expect(JS).toContain('parsePercent:')
  })

  it('loadAndRender opens an EventSource to /api/parse-progress', () => {
    expect(JS).toContain("new EventSource('/api/parse-progress')")
  })

  it('EventSource onmessage handler parses JSON and updates STATE.parsePercent', () => {
    expect(JS).toContain('STATE.parsePercent = pd.percent')
  })

  it('EventSource is closed when parsing completes (percent >= 100)', () => {
    expect(JS).toContain('_parseEs.close()')
  })

  it('finally block closes EventSource and resets STATE.parsePercent', () => {
    expect(JS).toContain('STATE.parsePercent = null')
  })

  it('render() loading branch includes parse-progress-bar element', () => {
    expect(JS).toContain('parse-progress-bar')
  })

  it('bar width is set from STATE.parsePercent', () => {
    expect(JS).toContain('STATE.parsePercent || 0')
  })
})

describe('parse-progress CSS (web-css.ts)', () => {
  it('.parse-progress-bar class is defined', () => {
    expect(CSS).toContain('.parse-progress-bar')
  })

  it('progress bar is fixed at top:0 left:0', () => {
    expect(CSS).toContain('position: fixed')
    expect(CSS).toContain('top: 0')
    expect(CSS).toContain('left: 0')
  })

  it('progress bar has transition for smooth animation', () => {
    expect(CSS).toContain('transition: width 0.25s ease')
  })

  it('progress bar has high z-index', () => {
    expect(CSS).toContain('z-index: 1001')
  })
})

describe('parse-progress server SSE (server-progress.ts)', () => {
  it('SSE output includes cached field', async () => {
    const { handleParseProgress } = await import('./server-progress.js')
    // Build a minimal fake req/res to capture what was written.
    const written: string[] = []
    const fakeRes = {
      writeHead: () => {},
      write: (s: string) => { written.push(s); return true },
      end: () => {},
      writableEnded: false,
      on: () => {},
    }
    const fakeReq = { on: (_: string, cb: () => void) => {} }

    // Trigger send (the handler calls send() immediately).
    handleParseProgress(fakeReq as any, fakeRes as any)
    // The immediate send() call should have written one SSE chunk.
    expect(written.length).toBeGreaterThan(0)
    expect(written[0]).toContain('"cached"')
  })

  it('does not throw ReferenceError when res.write throws on the initial send() call (TDZ guard)', async () => {
    // Dynamically re-import to avoid module caching from the test above.
    const mod = await import('./server-progress.js?bust=' + Date.now())
    const { handleParseProgress } = mod as typeof import('./server-progress.js')

    let endCalled = false
    const fakeRes = {
      writeHead: () => {},
      // Throw on FIRST write call — this triggers the catch block inside send().
      // If interval/exitPoll are still in TDZ at that point, the catch block
      // itself will throw: "ReferenceError: Cannot access 'interval' before initialization".
      write: (() => { throw new Error('write failed') }) as unknown as (s: string) => boolean,
      end: () => { endCalled = true },
      writableEnded: false,
      on: (_: string, _cb: () => void) => {},
    }
    const fakeReq = { on: (_: string, _cb: () => void) => {} }

    // Must NOT throw — the catch block should be able to reference interval/exitPoll safely.
    expect(() => handleParseProgress(fakeReq as any, fakeRes as any)).not.toThrow()
  })
})

describe('parse-progress browser JS guard (web-js.ts)', () => {
  it('EventSource onmessage handler logs parse error via console.warn', () => {
    expect(JS).toContain("console.warn('parse-progress SSE parse error'")
  })

  it('EventSource onmessage handler returns early on pd.cached', () => {
    expect(JS).toContain('pd.cached')
  })
})
