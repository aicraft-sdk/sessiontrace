import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { register } from './theme.js'
import { Command } from 'commander'
import * as configModule from '../config.js'

// Spy on config module functions
vi.mock('../config.js', () => ({
  readConfig: vi.fn(),
  saveConfig: vi.fn(),
  getConfigFilePath: vi.fn(() => '/mock/.config/tokentracker/config.json'),
}))

function makeProgram() {
  const program = new Command()
  program.exitOverride() // prevent process.exit from killing test runner
  register(program)
  return program
}

describe('theme command', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>
  let errorSpy: ReturnType<typeof vi.spyOn>
  const readConfig = configModule.readConfig as ReturnType<typeof vi.fn>
  const saveConfig = configModule.saveConfig as ReturnType<typeof vi.fn>

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    readConfig.mockResolvedValue({})
    saveConfig.mockResolvedValue(undefined)
    process.exitCode = undefined
  })

  afterEach(() => {
    consoleSpy.mockRestore()
    errorSpy.mockRestore()
    process.exitCode = undefined
  })

  describe('--list flag', () => {
    it('prints available themes', async () => {
      const program = makeProgram()
      await program.parseAsync(['theme', '--list'], { from: 'user' })
      const output = consoleSpy.mock.calls.map(c => c[0]).join('\n')
      expect(output).toContain('default')
    })
  })

  describe('theme <name>', () => {
    it('saves known theme to config and prints confirmation', async () => {
      const program = makeProgram()
      await program.parseAsync(['theme', 'default'], { from: 'user' })
      expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ theme: 'default' }))
      const output = consoleSpy.mock.calls.map(c => c[0]).join('\n')
      expect(output).toContain('default')
    })

    it('exits 1 with error message for unknown theme', async () => {
      const program = makeProgram()
      await program.parseAsync(['theme', 'doesnotexist'], { from: 'user' })
      expect(process.exitCode).toBe(1)
      const errOutput = errorSpy.mock.calls.map(c => c[0]).join('\n')
      expect(errOutput).toContain('doesnotexist')
    })
  })

  describe('theme (no arg)', () => {
    it('prints current theme from config when set', async () => {
      readConfig.mockResolvedValue({ theme: 'default' })
      const program = makeProgram()
      await program.parseAsync(['theme'], { from: 'user' })
      const output = consoleSpy.mock.calls.map(c => c[0]).join('\n')
      expect(output).toContain('default')
    })

    it('prints "default" when no theme in config', async () => {
      readConfig.mockResolvedValue({})
      const program = makeProgram()
      await program.parseAsync(['theme'], { from: 'user' })
      const output = consoleSpy.mock.calls.map(c => c[0]).join('\n')
      expect(output).toContain('default')
    })
  })
})
