import { describe, expect, it } from 'vitest'
import { namesFromScan } from './metrics.js'

describe('workflow names from one transcript', () => {
  it('counts subagents by type, skills by name and typed slash commands', () => {
    const calls = [
      { name: 'Task', input: { subagent_type: 'code-reviewer', prompt: 'x' } },
      { name: 'Agent', input: { subagent_type: 'Explore' } },
      { name: 'Task', input: {} },
      { name: 'Skill', input: { skill: 'pdf' } },
      { name: 'Skill', input: { name: 'docs' } },
      { name: 'Skill', input: {} },
      { name: 'Read', input: { path: '/x' } },
    ]
    const msgs = ['<command-name>/review</command-name>\n<command-args>x</command-args>', 'please run /not-a-command here', '<command-name>compact</command-name>']
    expect(namesFromScan(calls, msgs)).toEqual({
      subagents: ['code-reviewer', 'Explore', 'general-purpose'],
      skills: ['pdf', 'docs'],
      commands: ['/review', '/compact'],
    })
  })

  it('cuts long names and ignores non-string inputs', () => {
    const r = namesFromScan([{ name: 'Task', input: { subagent_type: 'a'.repeat(200) } }, { name: 'Skill', input: { skill: 42 } }], [])
    expect(r.subagents[0]).toHaveLength(80)
    expect(r.skills).toEqual([])
  })
})
