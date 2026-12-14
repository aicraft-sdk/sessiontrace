import { describe, it, expect, vi } from 'vitest'
import { Command } from 'commander'
import { register } from './holdout.js'

describe('holdout command registration', () => {
  it('registers a "holdout" subcommand with a --since option', () => {
    const program = new Command()
    register(program)
    const cmd = program.commands.find(c => c.name() === 'holdout')
    expect(cmd).toBeDefined()
    expect(cmd?.options.some(o => o.long === '--since')).toBe(true)
  })

  it('invokes runHoldoutCommand with the parsed --since option', async () => {
    const runHoldoutCommand = vi.fn().mockResolvedValue(undefined)
    vi.doMock('../holdout/index.js', () => ({ runHoldoutCommand }))
    vi.resetModules()
    const { register: freshRegister } = await import('./holdout.js')

    const program = new Command()
    program.exitOverride()
    freshRegister(program)
    await program.parseAsync(['node', 'tokentracker', 'holdout', '--since', '2026-08-01T00:00:00Z'])

    expect(runHoldoutCommand).toHaveBeenCalledWith({ since: '2026-08-01T00:00:00Z' })
    vi.doUnmock('../holdout/index.js')
    vi.resetModules()
  })
})
