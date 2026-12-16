import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { handleUpdate, type UpdateRouteDeps } from './server-update.js'
import type { UpdateCheckState } from '../update/check.js'

const state: UpdateCheckState = { current: '0.5.0', latest: '0.5.1', available: true, checkedAt: '2026-12-16T10:00:00Z', enabled: true, disabledBy: null, error: null }

function makeDeps(canUpdate = true): UpdateRouteDeps & { run: ReturnType<typeof vi.fn>; state: ReturnType<typeof vi.fn>; setCheck: ReturnType<typeof vi.fn> } {
  return {
    state: vi.fn(async () => state),
    setCheck: vi.fn(async () => {}),
    install: async (app: boolean) => app
      ? { kind: 'app', canUpdate: false, command: null, note: '' }
      : { kind: 'npm-global', canUpdate, command: 'npm install -g sessiontrace@latest', note: '' },
    run: vi.fn(async () => ({ ok: true, output: 'added 1 package' })),
    pricing: {
      info: vi.fn(async () => pricingInfo),
      setRefresh: vi.fn(async () => {}),
      refresh: vi.fn(async () => ({ ...pricingInfo, source: 'downloaded' })),
    },
    folders: {
      info: vi.fn(() => ({ enabled: false, setBy: null })),
      set: vi.fn(async (read: boolean) => ({ enabled: read, setBy: 'setting' })),
    },
  } as never
}
const pricingInfo = { source: 'bundled', asOf: '2026-12-16T09:50:00.000Z', models: 7589, refresh: { enabled: false, setBy: null } }

let deps = makeDeps()
let app = false
let server: Server
let base = ''

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (!(await handleUpdate(req, res, url, app, deps))) { res.writeHead(404); res.end() }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
}

describe('pricing routes', () => {
  it('status says which list is in use; the toggle and Refresh take the same guard as the update routes', async () => {
    deps = makeDeps()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = (deps as any).pricing
    expect(await (await fetch(base + '/api/pricing/status.json')).json()).toEqual(pricingInfo)
    expect((await post('/api/pricing/settings', { refresh: true })).status).toBe(200)
    expect(p.setRefresh).toHaveBeenCalledWith(true)
    expect((await post('/api/pricing/settings', { refresh: 'yes' })).status).toBe(400)
    expect(await (await post('/api/pricing/refresh', {})).json()).toMatchObject({ source: 'downloaded' })
    expect((await post('/api/pricing/refresh', {}, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await fetch(base + '/api/pricing/refresh')).status).toBe(405)
    expect(p.refresh).toHaveBeenCalledTimes(1)
  })

  it('project folders: status, the toggle, and the same POST guards', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const f = (deps as any).folders
    expect(await (await fetch(base + '/api/project-folders/status.json')).json()).toEqual({ enabled: false, setBy: null })
    expect(await (await post('/api/project-folders/settings', { read: true })).json()).toEqual({ enabled: true, setBy: 'setting' })
    expect(f.set).toHaveBeenCalledWith(true)
    expect((await post('/api/project-folders/settings', { read: 1 })).status).toBe(400)
    expect((await post('/api/project-folders/settings', { read: true }, { origin: 'https://evil.example' })).status).toBe(403)
    expect(f.set).toHaveBeenCalledTimes(1)
  })

  it('a failed download is a 502 that says the bundled prices stay', async () => {
    deps = makeDeps()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(deps as any).pricing.refresh.mockRejectedValue(new Error('HTTP 503'))
    const r = await post('/api/pricing/refresh', {})
    expect(r.status).toBe(502)
    expect((await r.json()).error).toContain('bundled prices stay in use')
  })
})

describe('update routes', () => {
  it('status: cached unless asked; check=1 is the daily check, check=now forces one', async () => {
    deps = makeDeps(); app = false
    expect(await (await fetch(base + '/api/update/status.json')).json()).toMatchObject({ current: '0.5.0', app: false, install: { canUpdate: true } })
    await fetch(base + '/api/update/status.json?check=1')
    await fetch(base + '/api/update/status.json?check=now')
    expect(deps.state.mock.calls.map((c) => c[0])).toEqual(['never', 'ifStale', 'always'])
  })

  it('the app engine never calls the registry', async () => {
    deps = makeDeps(); app = true
    await fetch(base + '/api/update/status.json?check=now')
    expect(deps.state).toHaveBeenCalledWith('never')
    const r = await post('/api/update/install', { version: '0.5.1' })
    expect(r.status).toBe(409)
    expect(deps.run).not.toHaveBeenCalled()
    app = false
  })

  it('settings toggle', async () => {
    deps = makeDeps()
    expect((await post('/api/update/settings', { check: false })).status).toBe(200)
    expect(deps.setCheck).toHaveBeenCalledWith(false)
    expect((await post('/api/update/settings', { check: 'no' })).status).toBe(400)
  })

  it('refuses cross-site requests, non-JSON bodies and GET', async () => {
    deps = makeDeps()
    expect((await post('/api/update/install', { version: '0.5.1' }, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post('/api/update/settings', { check: false }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    const form = await fetch(base + '/api/update/install', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"version":"0.5.1"}' })
    expect(form.status).toBe(415)
    expect((await fetch(base + '/api/update/install')).status).toBe(405)
    expect(deps.run).not.toHaveBeenCalled()
    expect(deps.setCheck).not.toHaveBeenCalled()
  })

  it('installs only the newer version the last check found', async () => {
    deps = makeDeps()
    expect((await post('/api/update/install', { version: '0.4.0' })).status).toBe(409)
    expect((await post('/api/update/install', { version: '9.9.9' })).status).toBe(409)
    expect((await post('/api/update/install', { version: '0.5.1; rm -rf ~' })).status).toBe(400)
    expect(deps.run).not.toHaveBeenCalled()
    const r = await post('/api/update/install', { version: '0.5.1' }, { origin: base })
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ ok: true, version: '0.5.1', restart: true })
    expect(deps.run).toHaveBeenCalledWith('0.5.1')
  })

  it('a copy that cannot update itself gets the command instead', async () => {
    deps = makeDeps(false)
    const r = await post('/api/update/install', { version: '0.5.1' })
    expect(r.status).toBe(409)
    expect(await r.json()).toMatchObject({ command: 'npm install -g sessiontrace@latest' })
    expect(deps.run).not.toHaveBeenCalled()
  })
})
