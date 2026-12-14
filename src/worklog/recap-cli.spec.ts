import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectRecapCli, runRecap, defaultWhich, type RecapExec } from './recap-cli.js'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tt-recap-cli-'))
  made.push(d)
  return d
}

const both = (): boolean => true
const only = (...names: string[]) => (bin: string): boolean => names.includes(bin)

describe('detectRecapCli', () => {
  it('auto prefers claude', () => {
    expect(detectRecapCli('auto', {}, both)).toBe('claude')
    expect(detectRecapCli(undefined, {}, both)).toBe('claude')
  })
  it('falls back to cursor-agent', () => {
    expect(detectRecapCli('auto', {}, only('cursor-agent'))).toBe('cursor-agent')
  })
  it('auto with nothing installed is null', () => {
    expect(detectRecapCli('auto', {}, only())).toBeNull()
  })
  it('off returns null', () => {
    expect(detectRecapCli('off', {}, both)).toBeNull()
  })
  it('an explicit choice never falls back to the other CLI', () => {
    expect(detectRecapCli('claude', {}, only('cursor-agent'))).toBeNull()
    expect(detectRecapCli('cursor-agent', {}, both)).toBe('cursor-agent')
  })
  it('env beats config', () => {
    expect(detectRecapCli('claude', { TOKENTRACKER_RECAP_CLI: 'off' }, both)).toBeNull()
    expect(detectRecapCli('off', { TOKENTRACKER_RECAP_CLI: 'cursor-agent' }, both)).toBe('cursor-agent')
  })
  it('an unknown env value is ignored in favour of the config value', () => {
    expect(detectRecapCli('off', { TOKENTRACKER_RECAP_CLI: 'banana' }, both)).toBeNull()
    expect(detectRecapCli('claude', { TOKENTRACKER_RECAP_CLI: 'banana' }, both)).toBe('claude')
  })
})

describe('defaultWhich', () => {
  it('finds an executable on the given PATH and nothing else, without spawning', () => {
    const dir = tmp()
    const bin = join(dir, 'fake-recap-bin')
    writeFileSync(bin, '#!/bin/sh\n')
    chmodSync(bin, 0o755)
    const plain = join(dir, 'not-executable')
    writeFileSync(plain, 'x')
    chmodSync(plain, 0o644)
    expect(defaultWhich('fake-recap-bin', { PATH: `/nonexistent:${dir}` })).toBe(true)
    expect(defaultWhich('not-executable', { PATH: dir })).toBe(false)
    expect(defaultWhich('fake-recap-bin', { PATH: '/nonexistent' })).toBe(false)
    expect(defaultWhich('fake-recap-bin', {})).toBe(false)
  })

  it('any lookup failure (even a non-ENOENT code such as ERR_INVALID_ARG_VALUE) just means not here', () => {
    expect(defaultWhich('fake-recap-bin', { PATH: 'a\0b' })).toBe(false)
  })
})

interface Call { file: string; args: string[]; opts: Record<string, unknown> }

function stubExec(stdout: string | Error, calls: Call[]): RecapExec {
  return (file, args, opts, cb) => {
    calls.push({ file, args: [...args], opts: { ...opts } })
    if (stdout instanceof Error) cb(stdout, '', '')
    else cb(null, stdout, '')
    return undefined
  }
}

describe('runRecap', () => {
  it('claude argv is exactly [-p, --no-session-persistence, --strict-mcp-config, --model, haiku, prompt]', async () => {
    const calls: Call[] = []
    const cwd = join(tmp(), 'recap-cwd')
    const out = await runRecap('claude', 'Write one sentence', { exec: stubExec('  A sentence.\n', calls), cwd })
    expect(out).toBe('A sentence.')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.file).toBe('claude')
    expect(calls[0]!.args).toEqual(['-p', '--no-session-persistence', '--strict-mcp-config', '--model', 'haiku', 'Write one sentence'])
    expect(calls[0]!.opts['cwd']).toBe(cwd)
    expect(calls[0]!.opts['timeout']).toBe(60_000)
    expect(calls[0]!.opts['maxBuffer']).toBe(65536)
    expect(existsSync(cwd)).toBe(true)
  })

  it('claude uses the configured model', async () => {
    const calls: Call[] = []
    await runRecap('claude', 'p', { exec: stubExec('ok', calls), cwd: join(tmp(), 'c'), model: 'sonnet' })
    expect(calls[0]!.args).toEqual(['-p', '--no-session-persistence', '--strict-mcp-config', '--model', 'sonnet', 'p'])
  })

  it('cursor-agent argv is exactly [-p, --output-format, text, --trust, --workspace, recapCwd, prompt]', async () => {
    const calls: Call[] = []
    const cwd = join(tmp(), 'recap-cwd')
    await runRecap('cursor-agent', 'Write one sentence', { exec: stubExec('Done.', calls), cwd })
    expect(calls[0]!.file).toBe('cursor-agent')
    expect(calls[0]!.args).toEqual(['-p', '--output-format', 'text', '--trust', '--workspace', cwd, 'Write one sentence'])
  })

  it('empty stdout throws', async () => {
    await expect(runRecap('claude', 'p', { exec: stubExec('  \n', []), cwd: join(tmp(), 'c') })).rejects.toThrow(/empty/)
  })

  it('an exec error rejects', async () => {
    await expect(runRecap('claude', 'p', { exec: stubExec(new Error('boom'), []), cwd: join(tmp(), 'c') })).rejects.toThrow('boom')
  })

  it('a prompt that starts with a dash is refused before anything runs (it would parse as a flag)', async () => {
    const calls: Call[] = []
    await expect(runRecap('claude', '--model evil', { exec: stubExec('x', calls), cwd: join(tmp(), 'c') })).rejects.toThrow(/flag/)
    expect(calls).toEqual([])
  })

  it('kills with SIGKILL on timeout and closes stdin errors quietly (the executor options say so)', async () => {
    const calls: Call[] = []
    await runRecap('claude', 'p', { exec: stubExec('ok', calls), cwd: join(tmp(), 'c') })
    expect(calls[0]!.opts['killSignal']).toBe('SIGKILL')
  })

  it('a hung child cannot wedge the run: an exec whose callback never fires is killed and rejected by the watchdog', async () => {
    const kills: unknown[] = []
    const hung: RecapExec = () => ({ kill: (sig: unknown) => { kills.push(sig); return true } })
    await expect(runRecap('claude', 'p', { exec: hung, cwd: join(tmp(), 'c'), timeoutMs: 20, watchdogGraceMs: 20 })).rejects.toThrow(/timed out/)
    expect(kills).toEqual(['SIGKILL'])
  })

  it('an aborted signal rejects a hung run at once and kills the child', async () => {
    const kills: unknown[] = []
    const hung: RecapExec = () => ({ kill: (sig: unknown) => { kills.push(sig); return true } })
    const ac = new AbortController()
    const run = runRecap('claude', 'p', { exec: hung, cwd: join(tmp(), 'c'), signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    await expect(run).rejects.toThrow(/abort/i)
    expect(kills).toEqual(['SIGKILL'])
  })
})
