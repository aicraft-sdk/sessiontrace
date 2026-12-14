import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

// Listing freshness must not cost a directory read per request: under an UNCHANGED stamp the 5 s listing cache still applies.
const projectDirReads: string[] = []
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    default: actual,
    readdir: ((p: unknown, ...rest: unknown[]) => {
      if (typeof p === 'string' && p.includes('tt-wl-gen-') && p.endsWith('-fx-proj-a')) projectDirReads.push(p)
      return (actual.readdir as (...a: unknown[]) => unknown)(p, ...rest)
    }) as typeof actual.readdir,
  }
})

const { createWorklogService } = await import('./service.js')
const { fixtureDeps, fixtureTmpRoots } = await import('../__fixtures__/worklog/fixture-deps.js')
const { at, newClaudeDir, writeTranscript } = await import('../__fixtures__/worklog/claude-gen.js')

const made: string[] = []
let prevTz: string | undefined
beforeAll(() => {
  prevTz = process.env['TZ']
  process.env['TZ'] = 'Europe/Madrid'
})
afterAll(() => {
  if (prevTz === undefined) delete process.env['TZ']
  else process.env['TZ'] = prevTz
  for (const d of [...made, ...fixtureTmpRoots]) rmSync(d, { recursive: true, force: true })
})

describe('listing cache under an unchanged stamp', () => {
  it('100 week and insights requests list each project directory a bounded number of times', async () => {
    const claudeDir = newClaudeDir(made)
    writeTranscript(claudeDir, '/fx/proj-a', 'base', [at('2026-09-14', 9, 0), at('2026-09-14', 9, 20)])
    expect(join(claudeDir, 'projects', '-fx-proj-a')).toContain('tt-wl-gen-')
    const svc = createWorklogService(fixtureDeps({ claudeDir }), { background: false })
    for (let i = 0; i < 5; i++) await svc.week('2026-09-07', []) // settle the stamp
    projectDirReads.length = 0
    for (let i = 0; i < 50; i++) {
      await svc.week('2026-09-07', [])
      await svc.insights('30', undefined, [])
    }
    // The clock is fixed, so the cache never expires: one fresh listing per distinct window start (week + insights), not per request.
    expect(projectDirReads.length).toBeLessThanOrEqual(2)
    svc.close()
  })
})
