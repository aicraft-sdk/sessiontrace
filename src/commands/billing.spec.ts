import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Command } from 'commander'
import { register as registerBilling } from './billing.js'

let stderrBuf: string[] = []
let originalStderrWrite: typeof process.stderr.write
let originalExitCode: typeof process.exitCode

beforeEach(() => {
  stderrBuf = []
  originalExitCode = process.exitCode
  originalStderrWrite = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    stderrBuf.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  }) as typeof process.stderr.write
  process.exitCode = undefined
})

afterEach(() => {
  process.stderr.write = originalStderrWrite
  process.exitCode = originalExitCode
})

function makeBillingProgram() {
  const program = new Command()
  program.exitOverride()
  registerBilling(program)
  return program
}

describe('billing --by-tag + --tag mutual exclusion (H2)', () => {
  it('exits with error when both --by-tag and --tag are passed together', async () => {
    const program = makeBillingProgram()
    // This should be caught before any I/O — no plan or sessions needed.
    // The guard fires as the very first thing in the action handler.
    await program.parseAsync(['node', 'cli', 'billing', '--by-tag', '--tag', 'foo', '--from-day', '1'])
    expect(stderrBuf.join('')).toMatch(/--by-tag.*--tag.*mutually exclusive|--tag.*--by-tag.*mutually exclusive/i)
    expect(process.exitCode).toBe(1)
  })
})
