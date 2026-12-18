import { describe, it, expect } from 'vitest'
import {
  BLOCK_END, BLOCK_START, CURSOR_RULE_NAME, LEGACY_BLOCK_END, LEGACY_BLOCK_START, INSTRUCTION_TEXT, MarkerError, cursorRuleText, removeMarkedBlock, upsertMarkedBlock,
} from './agent-instructions.js'

describe('INSTRUCTION_TEXT', () => {
  it('gives the three commands and when to call them', () => {
    expect(INSTRUCTION_TEXT).toContain("sessiontrace log start --title '<short task title>'")
    expect(INSTRUCTION_TEXT).toContain("sessiontrace log report --task-id <id> --summary '<one sentence>'")
    expect(INSTRUCTION_TEXT).toContain('sessiontrace log archive --task-id <id>')
  })

  it('forbids secrets, tokens, code, diffs, output, file contents and customer data in summaries', () => {
    for (const word of ['secrets', 'tokens', 'credentials', 'code', 'diffs', 'command output', 'file contents', 'customer data']) {
      expect(INSTRUCTION_TEXT).toContain(word)
    }
    expect(INSTRUCTION_TEXT).toMatch(/never include/i)
  })

  it('is ASCII only', () => {
    expect(/^[\x20-\x7e\n]*$/.test(INSTRUCTION_TEXT)).toBe(true)
  })

  it('never puts a placeholder inside double quotes, where an agent filling it in could trigger shell expansion', () => {
    expect(INSTRUCTION_TEXT).not.toMatch(/"[^"\n]*<[^"\n]*"/)
    expect(INSTRUCTION_TEXT).not.toContain('--title "')
    expect(INSTRUCTION_TEXT).not.toContain('--summary "')
  })

  it('tells agents never to put a single quote, a backtick or $( into a title or summary', () => {
    expect(INSTRUCTION_TEXT).toMatch(/single quote/)
    expect(INSTRUCTION_TEXT).toMatch(/backtick/)
    expect(INSTRUCTION_TEXT).toContain('$(')
  })
})

describe('upsertMarkedBlock / removeMarkedBlock', () => {
  it('appends a marked block to a file without one, keeping the user text byte for byte', () => {
    const out = upsertMarkedBlock('# Mine\n\nrules\n')
    expect(out.startsWith('# Mine\n\nrules\n')).toBe(true)
    expect(out).toContain(BLOCK_START)
    expect(out).toContain(INSTRUCTION_TEXT)
    expect(out.endsWith(`${BLOCK_END}\n`)).toBe(true)
  })

  it('creates the block in an empty file', () => {
    expect(upsertMarkedBlock('')).toBe(`${BLOCK_START}\n${INSTRUCTION_TEXT}\n${BLOCK_END}\n`)
  })

  it('is idempotent: upserting twice yields one block', () => {
    for (const base of ['# Mine\n', 'abc', '']) {
      const once = upsertMarkedBlock(base)
      expect(upsertMarkedBlock(once)).toBe(once)
      expect(once.split(BLOCK_START).length - 1).toBe(1)
    }
  })

  it('replaces an outdated block in place and leaves the text around it alone', () => {
    const stale = `before\n${BLOCK_START}\nold text\n${BLOCK_END}\nafter\n`
    expect(upsertMarkedBlock(stale)).toBe(`before\n${BLOCK_START}\n${INSTRUCTION_TEXT}\n${BLOCK_END}\nafter\n`)
  })

  it.each([
    ['empty', ''],
    ['no trailing newline', 'abc'],
    ['one trailing newline', 'abc\n'],
    ['two trailing newlines', 'abc\n\n'],
    ['blank lines inside', 'a\n\nb\n'],
    ['CRLF', 'abc\r\ndef\r\n'],
    ['CRLF without a final newline', 'abc\r\ndef'],
    ['a lone newline', '\n'],
  ])('install then uninstall restores the file exactly (%s)', (_label, base) => {
    expect(removeMarkedBlock(upsertMarkedBlock(base))).toBe(base)
  })

  it('uses the CRLF line ending of a CRLF file for the block it adds', () => {
    const out = upsertMarkedBlock('abc\r\n')
    expect(out).toBe(`abc\r\n${BLOCK_START}\r\n${INSTRUCTION_TEXT.split('\n').join('\r\n')}\r\n${BLOCK_END}\r\n`)
    expect(/(^|[^\r])\n/.test(out)).toBe(false)
  })

  it('remove on a file without a block returns it unchanged', () => {
    for (const t of ['', 'abc', '# Mine\n\nrules\n']) expect(removeMarkedBlock(t)).toBe(t)
  })

  it('removes a block in the middle, keeping the text on both sides', () => {
    const t = `before\n${BLOCK_START}\nbody\n${BLOCK_END}\nafter\n`
    expect(removeMarkedBlock(t)).toBe('before\nafter\n')
  })

  describe('unbalanced or ambiguous markers are refused, never guessed at', () => {
    const cases: Array<[string, string]> = [
      ['an orphan START', `x\n${BLOCK_START}\nno end\n`],
      ['an orphan END', `x\n${BLOCK_END}\ny\n`],
      ['two blocks', `${BLOCK_START}\na\n${BLOCK_END}\n${BLOCK_START}\nb\n${BLOCK_END}\n`],
      ['END before START', `${BLOCK_END}\nmid\n${BLOCK_START}\n`],
      ['two STARTs and one END', `${BLOCK_START}\n${BLOCK_START}\n${BLOCK_END}\n`],
    ]
    for (const [label, text] of cases) {
      it(`upsert and remove throw MarkerError for ${label}`, () => {
        expect(() => upsertMarkedBlock(text)).toThrow(MarkerError)
        expect(() => removeMarkedBlock(text)).toThrow(/unbalanced markers; fix by hand/)
      })
    }
  })

  describe('only a marker alone at the start of a line is a marker', () => {
    it('ignores markers quoted inside prose (inline, indented or trailing text)', () => {
      const prose = [
        `Use ${BLOCK_START} to begin and ${BLOCK_END} to finish.`,
        `  ${BLOCK_START}`,
        `${BLOCK_END} and more`,
        `see "${BLOCK_START}"`,
      ].join('\n') + '\n'
      expect(removeMarkedBlock(prose)).toBe(prose)
      const out = upsertMarkedBlock(prose)
      expect(out.startsWith(prose)).toBe(true)
      expect(removeMarkedBlock(out)).toBe(prose)
    })

    it('treats a marker followed by CR as a marker (CRLF files)', () => {
      const t = `a\r\n${BLOCK_START}\r\nbody\r\n${BLOCK_END}\r\nb\r\n`
      expect(removeMarkedBlock(t)).toBe('a\r\nb\r\n')
    })
  })
})

describe('cursorRuleText', () => {
  it('has alwaysApply true front matter and the instructions', () => {
    const t = cursorRuleText()
    expect(t.startsWith('---\n')).toBe(true)
    expect(t).toMatch(/\nalwaysApply: true\n/)
    expect(t).toContain(INSTRUCTION_TEXT)
    expect(CURSOR_RULE_NAME).toBe('sessiontrace-worklog.mdc')
  })
})

describe('blocks written before the rename', () => {
  const OLD = `before\n${LEGACY_BLOCK_START}\nold text\n${LEGACY_BLOCK_END}\nafter\n`

  it('install upgrades the block in place to the new markers', () => {
    expect(upsertMarkedBlock(OLD)).toBe(`before\n${BLOCK_START}\n${INSTRUCTION_TEXT}\n${BLOCK_END}\nafter\n`)
  })

  it('uninstall removes it', () => {
    expect(removeMarkedBlock(OLD)).toBe('before\nafter\n')
  })

  it('a joined-line hint written by an older release is still honoured', () => {
    const old = `abc\n${LEGACY_BLOCK_START}\n<!-- tokentracker-worklog:joined-line -->\nbody\n${LEGACY_BLOCK_END}\n`
    expect(removeMarkedBlock(old)).toBe('abc')
  })
})
