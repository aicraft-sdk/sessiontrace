import { describe, expect, it } from 'vitest'
import { DEFAULT_WORKER_EXIT_GRACE_MS, exitWhenWorkersAllow } from './serve-exit.js'

describe('exitWhenWorkersAllow', () => {
  const harness = (clean: boolean) => {
    const calls = { exit: [] as number[], kill: 0, waited: [] as number[] }
    const deps = {
      wait: async (ms: number) => { calls.waited.push(ms); return clean },
      exit: (code: number) => { calls.exit.push(code) },
      kill: () => { calls.kill++ },
    }
    return { calls, deps }
  }

  it('the default grace is 800 ms', async () => {
    expect(DEFAULT_WORKER_EXIT_GRACE_MS).toBe(800)
    const { calls, deps } = harness(true)
    await exitWhenWorkersAllow(3, deps)
    expect(calls.waited).toEqual([800])
    expect(calls).toMatchObject({ exit: [3], kill: 0 })
  })

  it('exits normally with the given code when every worker thread has exited', async () => {
    const { calls, deps } = harness(true)
    await exitWhenWorkersAllow(0, { ...deps, graceMs: 50 })
    expect(calls).toMatchObject({ exit: [0], kill: 0, waited: [50] })
  })

  it('kills the process instead (exit 137) only when a worker thread is still alive after the configurable grace', async () => {
    const { calls, deps } = harness(false)
    await exitWhenWorkersAllow(0, { ...deps, graceMs: 1500 })
    expect(calls).toMatchObject({ exit: [], kill: 1, waited: [1500] })
  })
})
