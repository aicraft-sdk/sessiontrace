import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// fs faults that cannot be produced with real files (EIO, EMFILE, ENAMETOOLONG on one entry).
const faults = vi.hoisted(() => new Map<string, string>())
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const inject = (p: unknown) => {
    const code = faults.get(String(p))
    if (code) throw Object.assign(new Error(`${code}: injected`), { code })
  }
  return {
    ...actual,
    readdir: ((p: never, ...rest: never[]) => { inject(p); return (actual.readdir as (...a: unknown[]) => unknown)(p, ...rest) }) as typeof actual.readdir,
    lstat: ((p: never, ...rest: never[]) => { inject(p); return (actual.lstat as (...a: unknown[]) => unknown)(p, ...rest) }) as typeof actual.lstat,
  }
})

import {
  listClaudeFiles, readClaudeSessions, claudeProjectsStatus, resetFailureLogForTest,
} from './claude.js'
import { createWorklogService } from '../service.js'
import { fixtureDeps } from '../../__fixtures__/worklog/fixture-deps.js'

const line = JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00+02:00', cwd: '/fx/proj-a', message: { role: 'user', content: 'hi' } }) + '\n'
const resolveRoot = (path: string) => ({ key: path, name: path.split('/').pop() ?? path, path })
const notExcluded = () => false

let root: string
const made: string[] = []
beforeEach(() => {
  faults.clear()
  resetFailureLogForTest()
  vi.restoreAllMocks()
  root = mkdtempSync(join(tmpdir(), 'tt-claude-faults-'))
  made.push(root)
})
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

function projectWith(files: Record<string, string>): string {
  const dir = join(root, '-fx-proj-a')
  mkdirSync(dir, { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  return dir
}

describe('claude source: single-entry and top-level fs faults', () => {
  it('ENAMETOOLONG / EIO on one transcript lstat is skipped and counted as broken, the rest of the day survives', async () => {
    const dir = projectWith({ 'good.jsonl': line, 'bad.jsonl': line, 'io.jsonl': line })
    faults.set(join(dir, 'bad.jsonl'), 'ENAMETOOLONG')
    faults.set(join(dir, 'io.jsonl'), 'EIO')
    const listed = await listClaudeFiles(root, 0)
    expect(listed.files.map((f) => f.sessionId)).toEqual(['good'])
    expect(listed.broken).toBe(2)
    expect(listed.unreadable).toBe(0)
  })

  it('ENAMETOOLONG on a subagents dir listing is skipped and counted', async () => {
    const dir = projectWith({ 'good.jsonl': line })
    mkdirSync(join(dir, 'sess1', 'subagents'), { recursive: true })
    faults.set(join(dir, 'sess1', 'subagents'), 'ENAMETOOLONG')
    const listed = await listClaudeFiles(root, 0)
    expect(listed.files.map((f) => f.sessionId)).toEqual(['good'])
    expect(listed.broken).toBe(1)
  })

  it('a non-errno error on an entry (e.g. ERR_INVALID_ARG_VALUE) is not an fs failure and still throws', async () => {
    const dir = projectWith({ 'good.jsonl': line })
    faults.set(join(dir, 'good.jsonl'), 'ERR_INVALID_ARG_VALUE')
    await expect(listClaudeFiles(root, 0)).rejects.toThrow()
  })

  it('EIO / EMFILE on the top-level readdir is reported as a generic failed dir, for list and status', async () => {
    faults.set(root, 'EIO')
    expect(await listClaudeFiles(root, 0)).toEqual({ found: false, reason: 'failed', files: [], unreadable: 0, broken: 0 })
    expect(await claudeProjectsStatus(root)).toEqual({ found: false, reason: 'failed' })
    faults.set(root, 'EMFILE')
    expect(await claudeProjectsStatus(root)).toEqual({ found: false, reason: 'failed' })
    const r = await readClaudeSessions({ projectsDir: root, sinceMs: 0, resolve: resolveRoot, isExcluded: notExcluded })
    expect(r.found).toBe(false)
    expect(r.reason).toBe('failed')
  })

  it('logs a failed projects dir once per error code, not on every status poll, and never with the path', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    faults.set(root, 'EIO')
    for (let i = 0; i < 5; i++) await claudeProjectsStatus(root)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(String(spy.mock.calls[0]![0])).toContain('EIO')
    expect(String(spy.mock.calls[0]![0])).not.toContain(root)
    faults.set(root, 'EMFILE')
    await claudeProjectsStatus(root)
    expect(spy).toHaveBeenCalledTimes(2)
  })
})

describe('worklog service: generic failed projects dir', () => {
  it('day and status report claude found:false with a generic reason (no path, no 500)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const claudeDir = mkdtempSync(join(tmpdir(), 'tt-svc-faults-'))
    made.push(claudeDir)
    faults.set(join(claudeDir, 'projects'), 'EIO')
    const svc = createWorklogService(fixtureDeps({ claudeDir }))
    const day = await svc.day('2026-09-30', [])
    expect(day.projects).toEqual([])
    expect(day.diagnostics.sources.claude).toEqual({ found: false, reason: 'Claude projects directory cannot be read' })
    expect((await svc.status()).sources.claude).toEqual(day.diagnostics.sources.claude)
  })
})

describe('claude source: which errno codes are data faults (P3 carry-in)', () => {
  it.each(['ESTALE', 'EBUSY', 'ENXIO', 'EISDIR', 'ELOOP'])('%s on one transcript lstat is skipped and counted as broken', async (code) => {
    const dir = projectWith({ 'good.jsonl': line, 'bad.jsonl': line })
    faults.set(join(dir, 'bad.jsonl'), code)
    const listed = await listClaudeFiles(root, 0)
    expect(listed.files.map((f) => f.sessionId)).toEqual(['good'])
    expect(listed.broken).toBe(1)
  })

  it.each(['EBADF', 'EINVAL', 'EFAULT'])('%s on one transcript lstat is a bug and throws', async (code) => {
    const dir = projectWith({ 'good.jsonl': line })
    faults.set(join(dir, 'good.jsonl'), code)
    await expect(listClaudeFiles(root, 0)).rejects.toThrow()
  })

  it.each(['EMFILE', 'ENOMEM'])('%s on one entry is skipped, counted and logged as a resource problem (not as a bad path)', async (code) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const dir = projectWith({ 'good.jsonl': line, 'bad.jsonl': line })
    faults.set(join(dir, 'bad.jsonl'), code)
    const listed = await listClaudeFiles(root, 0)
    expect(listed.files.map((f) => f.sessionId)).toEqual(['good'])
    expect(listed.broken).toBe(1)
    expect(spy).toHaveBeenCalledTimes(1)
    const msg = String(spy.mock.calls[0]![0])
    expect(msg).toContain(code)
    expect(msg).toMatch(/resource/i)
    expect(msg).not.toContain(root)
  })

  it('top-level EBADF is a bug and throws; EIO stays a generic failed directory', async () => {
    faults.set(root, 'EBADF')
    await expect(claudeProjectsStatus(root)).rejects.toThrow()
    faults.set(root, 'EIO')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await claudeProjectsStatus(root)).toEqual({ found: false, reason: 'failed' })
  })
})
