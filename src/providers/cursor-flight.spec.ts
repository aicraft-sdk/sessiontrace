import { afterEach, describe, expect, it } from 'vitest'
import { reopenCursorParsing, runCursorFlight, shutdownCursorParsing } from './cursor-flight.js'

function deferred<T = string>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const tick = () => new Promise<void>((r) => setImmediate(r))

afterEach(() => { shutdownCursorParsing(); reopenCursorParsing() })

describe('runCursorFlight', () => {
  it('single flight: concurrent callers of one key share one run', async () => {
    const gate = deferred()
    let runs = 0
    const fn = async () => { runs++; return gate.promise }
    const a = runCursorFlight('k', fn)
    const b = runCursorFlight('k', fn)
    await tick()
    expect(runs).toBe(1)
    gate.resolve('done')
    expect(await Promise.all([a, b])).toEqual(['done', 'done'])
  })

  it('starts a fresh run once the previous one settled', async () => {
    let runs = 0
    const fn = async () => ++runs
    expect(await runCursorFlight('k', fn)).toBe(1)
    expect(await runCursorFlight('k', fn)).toBe(2)
  })

  it('never more than one run in flight across keys: the second key waits for the first', async () => {
    const gate = deferred()
    const order: string[] = []
    const a = runCursorFlight('a', async () => { order.push('a:start'); await gate.promise; order.push('a:end'); return 'a' })
    const b = runCursorFlight('b', async () => { order.push('b:start'); return 'b' })
    await tick()
    await tick()
    expect(order).toEqual(['a:start'])
    gate.resolve('x')
    expect(await Promise.all([a, b])).toEqual(['a', 'b'])
    expect(order).toEqual(['a:start', 'a:end', 'b:start'])
  })

  it('a non-serialized run (the O(1) diagnostics) does not wait behind a long parse', async () => {
    const gate = deferred()
    const long = runCursorFlight('parse', () => gate.promise)
    const quick = await runCursorFlight('diag', async () => 'quick', { serialize: false })
    expect(quick).toBe('quick')
    gate.resolve('late')
    await long
  })

  it('a rejection reaches every joiner, is not remembered, and the queue keeps going', async () => {
    let runs = 0
    const failing = async () => { runs++; throw new Error('boom') }
    const a = runCursorFlight('k', failing)
    const b = runCursorFlight('k', failing)
    await expect(a).rejects.toThrow('boom')
    await expect(b).rejects.toThrow('boom')
    expect(runs).toBe(1)
    expect(await runCursorFlight('k', async () => 'recovered')).toBe('recovered')
    expect(await runCursorFlight('other', async () => 'next')).toBe('next')
  })

  it('shutdown aborts the signal of the running run and rejects queued runs without starting them', async () => {
    const gate = deferred()
    let seen: AbortSignal | undefined
    let queuedStarted = false
    const running = runCursorFlight('a', async (signal) => { seen = signal; await gate.promise; return 'a' })
    const queued = runCursorFlight('b', async () => { queuedStarted = true; return 'b' })
    const settled = Promise.allSettled([running, queued])
    await tick()
    expect(seen?.aborted).toBe(false)
    shutdownCursorParsing()
    expect(seen?.aborted).toBe(true)
    gate.reject(Object.assign(new Error('Cursor parse aborted'), { name: 'AbortError' }))
    const [r, q] = await settled
    expect(r.status).toBe('rejected')
    expect(q).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    expect(queuedStarted).toBe(false)
  })

  it('shutdown is permanent: a run requested after it rejects with AbortError and never calls fn', async () => {
    shutdownCursorParsing()
    let called = false
    await expect(runCursorFlight('k', async () => { called = true; return 'x' })).rejects.toMatchObject({ name: 'AbortError' })
    await expect(runCursorFlight('other', async () => { called = true; return 'x' }, { serialize: false })).rejects.toMatchObject({ name: 'AbortError' })
    expect(called).toBe(false)
  })

  it('a run queued before the shutdown stays dead even when the flight is reopened for a new server', async () => {
    const gate = deferred()
    let queuedStarted = false
    const running = runCursorFlight('a', async () => { await gate.promise; return 'a' })
    const queued = runCursorFlight('b', async () => { queuedStarted = true; return 'b' })
    const settled = Promise.allSettled([running, queued])
    await tick()
    shutdownCursorParsing()
    reopenCursorParsing() // a new server in the same process (tests); the old queue must not wake up
    gate.resolve('late')
    const [, q] = await settled
    expect(q).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    expect(queuedStarted).toBe(false)
  })

  it('works again after the flight is reopened (a new server in the same process)', async () => {
    shutdownCursorParsing()
    reopenCursorParsing()
    let aborted: boolean | undefined
    expect(await runCursorFlight('k', async (signal) => { aborted = signal.aborted; return 'ok' })).toBe('ok')
    expect(aborted).toBe(false)
  })
})
