import { describe, it, expect, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorklogService } from './service.js'
import type { RecapExec } from './recap-cli.js'
import type { DayPayload } from './types.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

// A recap store whose reads and writes fail with a code that is not E[A-Z0-9]+ (ERR_FS_FILE_TOO_LARGE):
// a request must still be answered, the failure is logged once (rate limited), and nothing is thrown.
const fault = vi.hoisted(() => ({ on: false }))
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  const boom = (): never => { throw Object.assign(new RangeError('File size is greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' }) }
  const isStore = (p: unknown): boolean => String(p).includes('worklog-recaps-v1.json')
  return {
    ...real,
    readFileSync: ((...a: Parameters<typeof real.readFileSync>) => (fault.on && isStore(a[0]) ? boom() : real.readFileSync(...a))) as typeof real.readFileSync,
    writeFileSync: ((...a: Parameters<typeof real.writeFileSync>) => (fault.on && isStore(a[0]) ? boom() : real.writeFileSync(...a))) as typeof real.writeFileSync,
  }
})

const DATE = '2026-09-30'
const MONDAY = '2026-09-28'
const made: string[] = []
afterAll(() => {
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

const exec: RecapExec = (_f, _a, _o, cb) => {
  setImmediate(() => cb(null, 'Fixed the login flow.', ''))
  return undefined
}
const projA = (d: DayPayload) => d.projects.find((p) => p.project.key === '/fx/proj-a')!

describe('recap store faults never reach a request', () => {
  it('day and week answer, the recap is still produced in memory, and the fault is logged once', async () => {
    fault.on = true
    const cwd = mkdtempSync(join(tmpdir(), 'tt-recap-faults-'))
    made.push(cwd)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const svc = createWorklogService(fixtureDeps({ recapCli: 'claude', recapExec: exec, recapCwd: join(cwd, 'cwd') }), { background: false })
    try {
      const firstDay = await svc.day(DATE, [])
      expect(firstDay.partial).toBe(false)
      expect(projA(firstDay).recap).toEqual({ status: 'pending' })
      await svc.settled()
      expect(projA(await svc.day(DATE, [])).recap).toMatchObject({ status: 'ready', text: 'Fixed the login flow.' })
      const week = await svc.week(MONDAY, [])
      expect(week.days.find((d) => d.date === DATE)!.recap).toMatchObject({ status: 'ready' })
      // One read fault and one write fault inside the same rate-limit window: one log line, no detail beyond the message.
      const lines = errSpy.mock.calls.filter((c) => String(c[0]).includes('recap store'))
      expect(lines).toHaveLength(1)
    } finally {
      fault.on = false
      errSpy.mockRestore()
      svc.close()
    }
  })
})
