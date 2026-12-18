import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { exportCloudSession, importCloudSessions, projectDirName } from './cloud-bundle.js'
import { bundleFileName, parseBundleFileName, readCloudRegistry } from './cloud-sessions.js'

const SID = '11111111-2222-3333-4444-555555555555'
let root: string
let prev: string | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'st-cloud-'))
  prev = process.env['SESSIONTRACE_CONFIG_DIR']
  process.env['SESSIONTRACE_CONFIG_DIR'] = join(root, 'config')
})
afterEach(() => {
  if (prev === undefined) delete process.env['SESSIONTRACE_CONFIG_DIR']; else process.env['SESSIONTRACE_CONFIG_DIR'] = prev
  rmSync(root, { recursive: true, force: true })
})

function seed(): string {
  const cwd = '/home/user/my.repo'
  const dir = join(root, 'vm', 'projects', projectDirName(cwd))
  mkdirSync(dir, { recursive: true })
  const line = JSON.stringify({ type: 'user', sessionId: SID, message: { content: 'use token sk-abcdefghijklmnopqrstuvwxyz123456 please' } })
  writeFileSync(join(dir, `${SID}.jsonl`), line + '\n' + JSON.stringify({ type: 'assistant', sessionId: SID }) + '\n')
  return cwd
}

describe('cloud bundle names', () => {
  it('round trips and rejects odd names', () => {
    const n = bundleFileName('-home-user-repo', SID)
    expect(parseBundleFileName(n)).toEqual({ projectDir: '-home-user-repo', sessionId: SID })
    expect(parseBundleFileName('other.jsonl')).toBeNull()
    expect(parseBundleFileName(`claude-web__..__${SID}.jsonl`)).toBeNull()
  })
})

describe('export-cloud and import', () => {
  it('exports with redaction, imports once, tags the session and is idempotent', () => {
    const cwd = seed()
    const r = exportCloudSession({ projectsDir: join(root, 'vm', 'projects'), outDir: join(root, 'out'), cwd, redact: true })
    expect(r.sessionId).toBe(SID)
    expect(r.redacted).toBeGreaterThan(0)
    const text = readFileSync(r.file, 'utf8')
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
    for (const l of text.trim().split('\n')) JSON.parse(l)

    const home = join(root, 'laptop', 'projects')
    const first = importCloudSessions([join(root, 'out')], home)
    expect(first.map((x) => x.status)).toEqual(['imported'])
    expect(existsSync(join(home, projectDirName(cwd), `${SID}.jsonl`))).toBe(true)
    expect(readCloudRegistry()[SID]?.origin).toBe('claude-web')
    expect(importCloudSessions([r.file], home).map((x) => x.status)).toEqual(['unchanged'])
  })

  it('skips files that are not bundles', () => {
    const bad = join(root, 'claude-web__x__notajsonl01.jsonl')
    writeFileSync(bad, 'hello')
    expect(importCloudSessions([bad], join(root, 'p'))[0]?.status).toBe('skipped')
    expect(importCloudSessions([join(root, 'missing')], join(root, 'p'))[0]?.status).toBe('skipped')
  })

  it('fails clearly when there is no transcript', () => {
    expect(() => exportCloudSession({ projectsDir: join(root, 'nope'), outDir: join(root, 'o'), cwd: '/x', redact: true })).toThrow(/No Claude Code sessions/)
  })
})
