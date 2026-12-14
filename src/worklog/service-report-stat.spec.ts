import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// One stat (an lstat: a symlinked or non-regular store is a refusal) of the report log per request: status() and day() derive reportLog.exists, the report source
// diagnostic and the reader's cache key from the same stat, so they cannot disagree about the file.
const stats = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: ((p: never, ...rest: never[]) => {
      stats.paths.push(String(p))
      return (actual.lstat as (...a: unknown[]) => unknown)(p, ...rest)
    }) as typeof actual.lstat,
  }
})

import { createWorklogService, type WorklogService } from './service.js'
import { appendEvent } from './store.js'
import { fixtureDeps, fixtureTmpRoots } from '../__fixtures__/worklog/fixture-deps.js'

const services: WorklogService[] = []
afterAll(() => {
  for (const s of services) s.close()
  for (const d of fixtureTmpRoots) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => { stats.paths.length = 0 })

const count = (file: string): number => stats.paths.filter((p) => p === file).length

describe('report log stat is shared per request', () => {
  it('status() stats the report log once, whether or not it exists', async () => {
    const deps = fixtureDeps()
    const svc = createWorklogService(deps)
    services.push(svc)
    const absent = await svc.status()
    expect(absent.reportLog.exists).toBe(false)
    expect(count(deps.reportLogFile)).toBe(1)

    await appendEvent(deps.reportLogFile, {
      taskID: 't1', timestamp: '2026-10-01T09:00:00.000Z', kind: 'task.started', project: { name: 'a', path: '/fx/proj-a' }, taskTitle: 'x', source: { tool: 'claude' },
    })
    stats.paths.length = 0
    const present = await svc.status()
    expect(present.reportLog.exists).toBe(true)
    expect(present.sources.report.found).toBe(true)
    expect(count(deps.reportLogFile)).toBe(1)
  })

  it('day() stats the report log once and its report source agrees with it', async () => {
    const deps = fixtureDeps()
    writeFileSync(join(deps.cacheDir, 'unrelated'), '')
    const svc = createWorklogService(deps)
    services.push(svc)
    const day = await svc.day('2026-10-01', [])
    expect(day.diagnostics.sources.report.found).toBe(false)
    expect(count(deps.reportLogFile)).toBe(1)
  })
})
