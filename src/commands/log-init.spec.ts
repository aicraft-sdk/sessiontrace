import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_PATH_ENV_KEYS, isolateDataPathEnv } from '../__fixtures__/worklog/fixture-deps.js'

// log-init.ts reaches worklog/deps.ts (home defaults): isolate every data-path env var BEFORE the dynamic import.
const ENV_KEYS = ['HOME', 'TOKENTRACKER_CACHE_DIR', 'TOKENTRACKER_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'TOKENTRACKER_WORKLOG_FILE', ...DATA_PATH_ENV_KEYS] as const
const saved: Record<string, string | undefined> = {}
const made: string[] = []
let init: typeof import('./log-init.js')
let ai: typeof import('../worklog/agent-instructions.js')

function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  made.push(d)
  return d
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env['HOME'] = mkTmp('tt-init-home-')
  process.env['TOKENTRACKER_CACHE_DIR'] = mkTmp('tt-init-cache-')
  process.env['TOKENTRACKER_CONFIG_DIR'] = mkTmp('tt-init-config-')
  process.env['CLAUDE_CONFIG_DIR'] = mkTmp('tt-init-claude-')
  isolateDataPathEnv(mkTmp)
  init = await import('./log-init.js')
  ai = await import('../worklog/agent-instructions.js')
})

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  for (const d of made) rmSync(d, { recursive: true, force: true })
})

function run(opts: Parameters<typeof import('./log-init.js').runLogInit>[0]): { code: number; out: string; err: string } {
  let out = ''
  let err = ''
  const code = init.runLogInit(opts, { stdout: (s) => { out += s }, stderr: (s) => { err += s } })
  return { code, out, err }
}

describe('log init', () => {
  it('print does not write', () => {
    const dir = mkTmp('tt-init-print-')
    const r = run({ claudeMd: join(dir, 'CLAUDE.md'), rulesDir: join(dir, 'rules') })
    expect(r.code).toBe(0)
    expect(r.out).toContain(ai.INSTRUCTION_TEXT)
    expect(readdirSync(dir)).toEqual([])
  })

  it('install twice yields one block and the user text survives', () => {
    const dir = mkTmp('tt-init-twice-')
    const f = join(dir, 'sub', 'CLAUDE.md')
    expect(run({ installClaude: true, claudeMd: f }).code).toBe(0)
    writeFileSync(f, `# Mine\n${readFileSync(f, 'utf8')}`)
    expect(run({ installClaude: true, claudeMd: f }).code).toBe(0)
    const text = readFileSync(f, 'utf8')
    expect(text.split(ai.BLOCK_START).length - 1).toBe(1)
    expect(text.startsWith('# Mine\n')).toBe(true)
  })

  it('bak written once, from the original', () => {
    const dir = mkTmp('tt-init-bak-')
    const f = join(dir, 'CLAUDE.md')
    writeFileSync(f, '# original\n')
    run({ installClaude: true, claudeMd: f })
    expect(readFileSync(`${f}.bak`, 'utf8')).toBe('# original\n')
    run({ installClaude: true, claudeMd: f })
    run({ uninstall: true, claudeMd: f, rulesDir: join(dir, 'rules') })
    expect(readFileSync(`${f}.bak`, 'utf8')).toBe('# original\n')
  })

  it('no bak when the file did not exist', () => {
    const dir = mkTmp('tt-init-nobak-')
    const f = join(dir, 'CLAUDE.md')
    run({ installClaude: true, claudeMd: f })
    expect(existsSync(`${f}.bak`)).toBe(false)
    expect(existsSync(f)).toBe(true)
  })

  it('cursor rule file written with alwaysApply', () => {
    const dir = mkTmp('tt-init-cursor-')
    const rules = join(dir, 'rules')
    expect(run({ installCursor: true, rulesDir: rules }).code).toBe(0)
    const text = readFileSync(join(rules, 'sessiontrace-worklog.mdc'), 'utf8')
    expect(text).toMatch(/alwaysApply: true/)
    expect(text).toContain(ai.INSTRUCTION_TEXT)
  })

  it('uninstall removes both and keeps user text', () => {
    const dir = mkTmp('tt-init-un-')
    const f = join(dir, 'CLAUDE.md')
    const rules = join(dir, 'rules')
    writeFileSync(f, '# Mine\n')
    run({ installClaude: true, installCursor: true, claudeMd: f, rulesDir: rules })
    const r = run({ uninstall: true, claudeMd: f, rulesDir: rules })
    expect(r.code).toBe(0)
    expect(readFileSync(f, 'utf8')).toBe('# Mine\n')
    expect(existsSync(join(rules, 'sessiontrace-worklog.mdc'))).toBe(false)
  })

  it('uninstall with nothing installed is a quiet success', () => {
    const dir = mkTmp('tt-init-un0-')
    expect(run({ uninstall: true, claudeMd: join(dir, 'CLAUDE.md'), rulesDir: join(dir, 'rules') }).code).toBe(0)
  })

  it('combining --uninstall with an install flag is a usage error (exit 2)', () => {
    const dir = mkTmp('tt-init-conflict-')
    const r = run({ uninstall: true, installClaude: true, claudeMd: join(dir, 'CLAUDE.md') })
    expect(r.code).toBe(2)
    expect(r.err).toMatch(/cannot be combined/)
    expect(readdirSync(dir)).toEqual([])
  })

  it('default CLAUDE.md is ${CLAUDE_CONFIG_DIR:-~/.claude}/CLAUDE.md and the rules dir is ~/.cursor/rules, from the isolated env', () => {
    const p = init.defaultInitPaths()
    expect(p.claudeMd).toBe(join(process.env['CLAUDE_CONFIG_DIR']!, 'CLAUDE.md'))
    expect(p.rulesDir).toBe(join(process.env['HOME']!, '.cursor', 'rules'))
  })

  it('falls back to ~/.claude when CLAUDE_CONFIG_DIR is unset or empty', () => {
    const saved = process.env['CLAUDE_CONFIG_DIR']
    try {
      for (const v of [undefined, '']) {
        if (v === undefined) delete process.env['CLAUDE_CONFIG_DIR']
        else process.env['CLAUDE_CONFIG_DIR'] = v
        expect(init.defaultInitPaths().claudeMd).toBe(join(process.env['HOME']!, '.claude', 'CLAUDE.md'))
      }
    } finally {
      if (saved === undefined) delete process.env['CLAUDE_CONFIG_DIR']
      else process.env['CLAUDE_CONFIG_DIR'] = saved
    }
  })
})

describe('log init acts only on the targets the user selected', () => {
  /** Puts a marked block in the default CLAUDE.md and a rule file in the default rules dir (isolated HOME). */
  function plantDefaults(): { claudeMd: string; rule: string } {
    const d = init.defaultInitPaths()
    run({ installClaude: true, installCursor: true, claudeMd: d.claudeMd, rulesDir: d.rulesDir })
    return { claudeMd: d.claudeMd, rule: join(d.rulesDir, ai.CURSOR_RULE_NAME) }
  }

  it('--uninstall --claude-md <path> leaves the default rules dir alone', () => {
    const d = plantDefaults()
    const other = join(mkTmp('tt-init-sel-'), 'CLAUDE.md')
    run({ installClaude: true, claudeMd: other })
    expect(run({ uninstall: true, claudeMd: other }).code).toBe(0)
    expect(readFileSync(other, 'utf8')).not.toContain(ai.BLOCK_START)
    expect(existsSync(d.rule)).toBe(true)
    expect(readFileSync(d.claudeMd, 'utf8')).toContain(ai.BLOCK_START)
  })

  it('--uninstall --rules-dir <dir> leaves the default CLAUDE.md alone', () => {
    const d = plantDefaults()
    const dir = join(mkTmp('tt-init-sel-'), 'rules')
    run({ installCursor: true, rulesDir: dir })
    expect(run({ uninstall: true, rulesDir: dir }).code).toBe(0)
    expect(existsSync(join(dir, ai.CURSOR_RULE_NAME))).toBe(false)
    expect(existsSync(d.rule)).toBe(true)
    expect(readFileSync(d.claudeMd, 'utf8')).toContain(ai.BLOCK_START)
  })

  it('--uninstall with neither path removes both defaults', () => {
    const d = plantDefaults()
    expect(run({ uninstall: true }).code).toBe(0)
    expect(existsSync(d.rule)).toBe(false)
    expect(readFileSync(d.claudeMd, 'utf8')).not.toContain(ai.BLOCK_START)
  })

  it('--install-claude with a --rules-dir does not write the rules dir', () => {
    const dir = mkTmp('tt-init-sel-')
    run({ installClaude: true, claudeMd: join(dir, 'CLAUDE.md'), rulesDir: join(dir, 'rules') })
    expect(existsSync(join(dir, 'rules'))).toBe(false)
  })
})

describe('log init refuses files whose markers are not exactly one START then one END', () => {
  const START = '<!-- tokentracker-worklog:start -->'
  const END = '<!-- tokentracker-worklog:end -->'
  const bad: Array<[string, string]> = [
    ['an orphan START', `# Mine\n${START}\nno end\n`],
    ['an orphan END', `# Mine\n${END}\n`],
    ['two blocks', `${START}\na\n${END}\n${START}\nb\n${END}\n`],
  ]
  for (const [label, text] of bad) {
    for (const mode of ['install', 'uninstall'] as const) {
      it(`${mode} exits 1, says so and leaves the file untouched: ${label}`, () => {
        const dir = mkTmp('tt-init-bad-')
        const f = join(dir, 'CLAUDE.md')
        writeFileSync(f, text)
        const r = run(mode === 'install' ? { installClaude: true, claudeMd: f } : { uninstall: true, claudeMd: f })
        expect(r.code).toBe(1)
        expect(r.err).toMatch(/unbalanced markers; fix by hand/)
        expect(readFileSync(f, 'utf8')).toBe(text)
        expect(existsSync(`${f}.bak`)).toBe(false)
      })
    }
  }

  it('a marker quoted inside prose is not a marker: install works and uninstall restores the file', () => {
    const dir = mkTmp('tt-init-prose-')
    const f = join(dir, 'CLAUDE.md')
    const prose = `Write ${START} to begin.\n`
    writeFileSync(f, prose)
    expect(run({ installClaude: true, claudeMd: f }).code).toBe(0)
    expect(run({ uninstall: true, claudeMd: f }).code).toBe(0)
    expect(readFileSync(f, 'utf8')).toBe(prose)
  })

  it('install then uninstall through the command restores abc and abc blank-line files exactly', () => {
    for (const base of ['abc', 'abc\n\n']) {
      const f = join(mkTmp('tt-init-rt-'), 'CLAUDE.md')
      writeFileSync(f, base)
      run({ installClaude: true, claudeMd: f })
      run({ uninstall: true, claudeMd: f })
      expect(readFileSync(f, 'utf8')).toBe(base)
    }
  })
})

describe('log init is byte-faithful for files that are not valid UTF-8', () => {
  // Each sample is a latin1 string: one character per byte, so the bytes on disk are exactly these code points.
  const bytesOf = (...b: number[]): string => String.fromCharCode(...b)
  const samples: Array<[string, string]> = [
    ['Latin-1 (caf\\xe9)', bytesOf(0x63, 0x61, 0x66, 0xe9, 0x0a)],
    ['a UTF-8 BOM', `${bytesOf(0xef, 0xbb, 0xbf)}# Mine\n`],
    ['a NUL byte', bytesOf(0x61, 0x00, 0x62, 0x0a)],
    ['invalid UTF-8 (lone continuation and 0xff)', bytesOf(0x80, 0xff, 0xfe, 0x61, 0xc3)],
    ['no trailing newline and a high byte', bytesOf(0x61, 0xe9)],
    ['valid UTF-8 outside ASCII', Buffer.from('caf\u00e9 \u2713\n', 'utf8').toString('latin1')],
  ]
  const read = (f: string): string => readFileSync(f, 'latin1')
  for (const [label, bytes] of samples) {
    it(`install then uninstall restores ${label} exactly, and the .bak is the original bytes`, () => {
      const f = join(mkTmp('tt-init-bytes-'), 'CLAUDE.md')
      writeFileSync(f, bytes, 'latin1')
      expect(run({ installClaude: true, claudeMd: f }).code).toBe(0)
      const installed = read(f)
      expect(installed.startsWith(bytes) || installed.includes(bytes)).toBe(true)
      expect(installed).toContain(ai.BLOCK_START)
      expect(read(`${f}.bak`)).toBe(bytes)
      expect(run({ uninstall: true, claudeMd: f }).code).toBe(0)
      expect(read(f)).toBe(bytes)
    })
  }

  it('the .bak keeps the original file mode (0600 stays 0600)', () => {
    const f = join(mkTmp('tt-init-mode-'), 'CLAUDE.md')
    writeFileSync(f, '# private\n')
    chmodSync(f, 0o600)
    run({ installClaude: true, claudeMd: f })
    expect(statSync(`${f}.bak`).mode & 0o777).toBe(0o600)
    expect(statSync(f).mode & 0o777).toBe(0o600)
  })
})

describe('log init and the pre-rename Cursor rule', () => {
  it('install replaces tokentracker-worklog.mdc with sessiontrace-worklog.mdc, uninstall removes either', () => {
    const rules = mkTmp('tt-init-legacy-')
    writeFileSync(join(rules, 'tokentracker-worklog.mdc'), 'old')
    expect(run({ installCursor: true, rulesDir: rules }).code).toBe(0)
    expect(existsSync(join(rules, 'tokentracker-worklog.mdc'))).toBe(false)
    expect(existsSync(join(rules, 'sessiontrace-worklog.mdc'))).toBe(true)
    writeFileSync(join(rules, 'tokentracker-worklog.mdc'), 'old')
    expect(run({ uninstall: true, rulesDir: rules }).code).toBe(0)
    expect(readdirSync(rules)).toEqual([])
  })
})
