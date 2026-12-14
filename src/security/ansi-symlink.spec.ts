import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { symlinkSync, writeFileSync, unlinkSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { readSessionFile } from '../fs-utils.js'
import { stripAnsi } from '../format.js'

const SUFFIX_TARGET = 'ansi-symlink-target.jsonl'
const SUFFIX_LINK = 'ansi-symlink-link.jsonl'

describe('security: symlink protection and ANSI sanitization', () => {
  const targetPath = join(tmpdir(), SUFFIX_TARGET)
  const linkPath = join(tmpdir(), SUFFIX_LINK)

  beforeEach(() => {
    // Create a real temp file and a symlink pointing to it
    writeFileSync(targetPath, '{"type":"user"}\n')
    if (existsSync(linkPath)) unlinkSync(linkPath)
    symlinkSync(targetPath, linkPath)
  })

  afterEach(() => {
    if (existsSync(linkPath)) unlinkSync(linkPath)
    if (existsSync(targetPath)) unlinkSync(targetPath)
  })

  it('readSessionFile returns null for a symlink path', async () => {
    const result = await readSessionFile(linkPath)
    expect(result).toBeNull()
  })

  it('stripAnsi removes color escape sequences', () => {
    expect(stripAnsi('\x1b[31mhi\x1b[0m')).toBe('hi')
  })

  it('stripAnsi removes clear-screen escape sequence', () => {
    expect(stripAnsi('\x1b[2J')).toBe('')
  })

  it('stripAnsi preserves text mixed with escapes', () => {
    expect(stripAnsi('foo\x1b[31mbar\x1b[0mbaz')).toBe('foobarbaz')
  })

  it('stripAnsi removes OSC 8 hyperlink sequences', () => {
    expect(stripAnsi('\x1b]8;;https://evil.example\x07click\x1b]8;;\x07')).toBe('click')
  })

  it('stripAnsi removes OSC sequence terminated with ESC backslash', () => {
    expect(stripAnsi('\x1b]0;title\x1b\\after')).toBe('after')
  })
})
