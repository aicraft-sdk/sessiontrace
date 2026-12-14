import { describe, it, expect } from 'vitest'
import { Command } from 'commander'
import { AGENT_SETUP, EXIT_CODES, register } from './log.js'
import { cleanText } from '../worklog/scrub.js'

// `log --help` describes the redaction rules; every claim it makes about a value is checked against the real behavior.
describe('log --help privacy text matches the redaction behavior', () => {
  it.each([
    ['a trailing digit run is ignored', 'max_tokens2', 'max_tokens2=5', 'max_tokens2=5'],
    ['a dotted name is not folded', 'max.tokens', 'max.tokens=5', 'max.[redacted]'],
    ['a kept setting after a cut stays', 'tokenizer=cl100k', 'password=ab,tokenizer=cl100k', '[redacted],tokenizer=cl100k'],
    ['a value-less parent never swallows the next key', 'credentials: [redacted]', 'credentials:\n  password: Tr0ub4dorX93q', 'credentials: [redacted]'],
    ['a vault password file is over-redacted', '--vault-password-file', '--vault-password-file ~/.vault_pass', '--vault-password-file [redacted]'],
    ['an application credentials path is over-redacted', 'GOOGLE_APPLICATION_CREDENTIALS=/path', 'GOOGLE_APPLICATION_CREDENTIALS=/path', '[redacted]'],
  ])('%s', (_label, helpMention, input, output) => {
    expect(EXIT_CODES).toContain(helpMention.split(' ')[0]!)
    expect(cleanText(input)).toBe(output)
  })

  it('states the bare-colon secret-shape threshold and the example in it is redacted', () => {
    expect(EXIT_CODES).toContain('"password: Tr0ub4dorX93q" becomes "credentials: [redacted]"')
    expect(cleanText('credentials:\n  password: Tr0ub4dorX93q')).toBe('credentials: [redacted]')
    expect(EXIT_CODES).toMatch(/8\+ characters, no spaces, with a digit, a symbol or mixed case/)
    expect(EXIT_CODES).toMatch(/only digits.*exactly password,\s+passwd, pwd, passphrase, pass, secret or token/s)
    expect(EXIT_CODES).toMatch(/whitespace after the\s+colon/)
    expect(cleanText('Fixed token: expiry')).toBe('Fixed token: expiry')
    expect(cleanText('password: 12345678')).toBe('[redacted]')
    expect(cleanText('Tokens: 12,345,678')).toBe('Tokens: 12,345,678')
    expect(cleanText('DB_PASSWORD=Password:2024')).toBe('[redacted]')
  })

  it('names the known gaps', () => {
    expect(EXIT_CODES).toMatch(/Known gaps: backslash-escaped JSON and PHP arrays/)
  })
})

describe('log --help documents agent setup and the recap boundary', () => {
  it('points to log init with its flags and says nothing is installed by default', () => {
    expect(AGENT_SETUP).toContain('tokentracker log init')
    for (const flag of ['--install-claude', '--install-cursor', '--uninstall', '--claude-md', '--rules-dir']) expect(AGENT_SETUP).toContain(flag)
    expect(AGENT_SETUP).toMatch(/prints only/i)
    expect(AGENT_SETUP).toMatch(/\.bak/)
  })

  it('documents the target selection, the CLAUDE_CONFIG_DIR default and the marker rules', () => {
    expect(AGENT_SETUP).toContain('CLAUDE_CONFIG_DIR')
    expect(AGENT_SETUP).toMatch(/only the targets? you name/i)
    expect(AGENT_SETUP).toMatch(/unbalanced markers/)
    expect(AGENT_SETUP).toMatch(/alone on (its|a) line/)
  })

  it('is ASCII only', () => {
    expect(/^[\x20-\x7e\n]*$/.test(AGENT_SETUP)).toBe(true)
  })
})

describe('log init option help', () => {
  const init = (): Command => {
    const program = new Command()
    register(program)
    return program.commands.find((c) => c.name() === 'log')!.commands.find((c) => c.name() === 'init')!
  }
  const describe_ = (flag: string): string => init().options.find((o) => o.long === flag)!.description

  it('--claude-md names the CLAUDE_CONFIG_DIR default', () => {
    expect(describe_('--claude-md')).toContain('CLAUDE_CONFIG_DIR')
  })

  it('--uninstall says it acts only on the named targets and what no path flag means', () => {
    expect(describe_('--uninstall')).toMatch(/only the targets you name/)
    expect(describe_('--uninstall')).toMatch(/no path flag/)
  })
})

