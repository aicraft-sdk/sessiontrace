import { vi, describe, it, expect, afterEach } from 'vitest'
import { evaluateAlerts } from './check.js'

// hook-handler runs evaluateAlerts on every Claude Code tool call. With an invalid TOKENTRACKER_CONFIG_DIR that call
// fails the same way every time: the stderr line must appear once per process (and per distinct message), not on
// every hook call. Evaluation still never throws.

const saved = process.env['TOKENTRACKER_CONFIG_DIR']
afterEach(() => {
  vi.restoreAllMocks()
  if (saved === undefined) delete process.env['TOKENTRACKER_CONFIG_DIR']
  else process.env['TOKENTRACKER_CONFIG_DIR'] = saved
})

function capture(): string[] {
  const lines: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((...args: Parameters<typeof process.stderr.write>) => {
    lines.push(String(args[0]))
    return true
  })
  return lines
}

describe('evaluateAlerts failure line', () => {
  it('an invalid TOKENTRACKER_CONFIG_DIR is reported once per process, however many hook calls follow, and never throws', async () => {
    process.env['TOKENTRACKER_CONFIG_DIR'] = 'relative/config-dir'
    const lines = capture()
    await evaluateAlerts()
    await evaluateAlerts()
    await evaluateAlerts()
    const failed = lines.filter((l) => l.includes('evaluateAlerts failed'))
    expect(failed).toHaveLength(1)
    expect(failed[0]).toContain('TOKENTRACKER_CONFIG_DIR')
  })

  it('a different failure message is still reported (the guard is per message, not a global mute)', async () => {
    process.env['TOKENTRACKER_CONFIG_DIR'] = 'another/relative/dir'
    const lines = capture()
    await evaluateAlerts()
    await evaluateAlerts()
    expect(lines.filter((l) => l.includes('evaluateAlerts failed'))).toHaveLength(1)
  })
})
