import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'http'
import { handleWorkflows, resetWorkflowsMemoForTest } from './server-workflows.js'

const metrics = {
  sessions: { total: 2, withSubagents: 1, withSkills: 0, withCommands: 1 },
  totals: { subagents: 3, skills: 0, commands: 1 },
  subagents: [{ name: 'Explore', count: 3, sessions: 1 }], skills: [], commands: [{ name: '/review', count: 1, sessions: 1 }],
  projects: [{ project: 'p', sessions: 2, subagents: 3, skills: 0, commands: 1 }],
}

async function call(path: string, collect = vi.fn(async () => metrics), now = () => 0) {
  let out: { status: number; body: any } = { status: 0, body: null } // eslint-disable-line @typescript-eslint/no-explicit-any
  const send = (_res: ServerResponse, status: number, body: unknown) => { out = { status, body } }
  const handled = await handleWorkflows({ method: 'GET' } as IncomingMessage, {} as ServerResponse, new URL(path, 'http://127.0.0.1'), send, collect, now)
  return { handled, ...out, collect }
}

describe('/api/workflows.json', () => {
  it('answers the period, and other paths are not its business', async () => {
    resetWorkflowsMemoForTest()
    const r = await call('/api/workflows.json?period=today')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ period: 'today', provider: 'all', totals: { subagents: 3 } })
    expect(r.collect).toHaveBeenCalledWith('today')
    expect((await call('/api/other.json')).handled).toBe(false)
  })

  it('rejects an unknown period and answers other providers with an empty result and a note', async () => {
    resetWorkflowsMemoForTest()
    expect((await call('/api/workflows.json?period=decade')).status).toBe(400)
    const r = await call('/api/workflows.json?period=week&provider=cursor')
    expect(r.collect).not.toHaveBeenCalled()
    expect(r.body.totals).toEqual({ subagents: 0, skills: 0, commands: 0 })
    expect(r.body.note).toMatch(/Claude Code transcripts/)
  })

  it('keeps a result 60 s per period, and forgets a failure', async () => {
    resetWorkflowsMemoForTest()
    const collect = vi.fn(async () => metrics)
    await call('/api/workflows.json?period=week', collect, () => 1000)
    await call('/api/workflows.json?period=week', collect, () => 30_000)
    expect(collect).toHaveBeenCalledTimes(1)
    await call('/api/workflows.json?period=week', collect, () => 70_000)
    expect(collect).toHaveBeenCalledTimes(2)
    const failing = vi.fn(async () => { throw new Error('boom') })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await call('/api/workflows.json?period=month', failing)).status).toBe(500)
    expect((await call('/api/workflows.json?period=month', collect)).status).toBe(200)
  })
})
