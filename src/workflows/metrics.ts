// Workflow metrics for everyone, read from Claude Code transcripts: which subagents were dispatched (Task / Agent
// tool calls, by subagent_type), which skills ran (Skill tool calls) and which slash commands were typed
// (<command-name> blocks in user messages). Counts only: transcripts say nothing reliable about phases, so none are
// guessed. Reads the agents' own session files (never project folders) and keeps no message text beyond the names.
import type { DateRange } from '../types.js'
import { discoverAllSessions } from '../providers/index.js'
import { collectJsonlFiles, isFileStaleForRange, runWithConcurrency, scanJsonlFile } from '../optimize/_shared.js'

export interface NamedCount {
  name: string
  /** Times it was used in the period. */
  count: number
  /** Sessions it was used in. */
  sessions: number
}

export interface WorkflowProjectRow {
  project: string
  sessions: number
  subagents: number
  skills: number
  commands: number
}

export interface WorkflowMetrics {
  sessions: { total: number; withSubagents: number; withSkills: number; withCommands: number }
  totals: { subagents: number; skills: number; commands: number }
  subagents: NamedCount[]
  skills: NamedCount[]
  commands: NamedCount[]
  projects: WorkflowProjectRow[]
}

const NAME_MAX = 80
const COMMAND_RE = /<command-name>\s*\/?([^<\s]{1,80})\s*<\/command-name>/g
const FILE_CONCURRENCY = 16

function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t ? t.slice(0, NAME_MAX) : null
}

/** One transcript's names, in order of use (pure; exported for specs). */
export function namesFromScan(calls: Array<{ name: string; input: Record<string, unknown> }>, userMessages: string[]): { subagents: string[]; skills: string[]; commands: string[] } {
  const subagents: string[] = []
  const skills: string[] = []
  const commands: string[] = []
  for (const c of calls) {
    if (c.name === 'Task' || c.name === 'Agent') subagents.push(cleanName(c.input['subagent_type']) ?? 'general-purpose')
    else if (c.name === 'Skill') {
      const n = cleanName(c.input['skill']) ?? cleanName(c.input['name'])
      if (n) skills.push(n)
    }
  }
  for (const m of userMessages) for (const hit of m.matchAll(COMMAND_RE)) commands.push('/' + hit[1]!)
  return { subagents, skills, commands }
}

class Counter {
  private counts = new Map<string, { count: number; sessions: Set<string> }>()
  add(names: string[], session: string): void {
    for (const n of names) {
      const e = this.counts.get(n) ?? { count: 0, sessions: new Set<string>() }
      e.count++
      e.sessions.add(session)
      this.counts.set(n, e)
    }
  }
  rows(): NamedCount[] {
    return [...this.counts].map(([name, e]) => ({ name, count: e.count, sessions: e.sessions.size }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  }
}

/** A session's subagent transcripts (…/<session>/subagents/agent-x.jsonl) count toward their parent session. */
function sessionOf(file: string): string {
  const m = /\/([^/]+)\/subagents\/[^/]+\.jsonl$/.exec(file)
  return m ? m[1]! : (file.split('/').pop() ?? file).replace(/\.jsonl$/, '')
}

export async function collectWorkflowMetrics(range: DateRange | undefined): Promise<WorkflowMetrics> {
  const sources = await discoverAllSessions('claude')
  const tasks: Array<{ file: string; project: string }> = []
  for (const source of sources) {
    for (const file of await collectJsonlFiles(source.path)) {
      if (await isFileStaleForRange(file, range)) continue
      tasks.push({ file, project: source.project })
    }
  }
  const sub = new Counter(), skill = new Counter(), cmd = new Counter()
  const sessions = new Map<string, { project: string; subagents: number; skills: number; commands: number }>()
  await runWithConcurrency(tasks, FILE_CONCURRENCY, async ({ file, project }) => {
    const scan = await scanJsonlFile(file, project, range)
    const names = namesFromScan(scan.calls, scan.userMessages)
    const active = scan.calls.length > 0 || scan.userMessages.length > 0
    if (!active) return
    const id = sessionOf(file)
    const s = sessions.get(id) ?? { project, subagents: 0, skills: 0, commands: 0 }
    s.subagents += names.subagents.length
    s.skills += names.skills.length
    s.commands += names.commands.length
    sessions.set(id, s)
    sub.add(names.subagents, id)
    skill.add(names.skills, id)
    cmd.add(names.commands, id)
  })
  const byProject = new Map<string, WorkflowProjectRow>()
  for (const s of sessions.values()) {
    const p = byProject.get(s.project) ?? { project: s.project, sessions: 0, subagents: 0, skills: 0, commands: 0 }
    p.sessions++
    p.subagents += s.subagents
    p.skills += s.skills
    p.commands += s.commands
    byProject.set(s.project, p)
  }
  const all = [...sessions.values()]
  const subagents = sub.rows(), skills = skill.rows(), commands = cmd.rows()
  const sum = (rows: NamedCount[]) => rows.reduce((t, r) => t + r.count, 0)
  return {
    sessions: {
      total: all.length,
      withSubagents: all.filter((s) => s.subagents > 0).length,
      withSkills: all.filter((s) => s.skills > 0).length,
      withCommands: all.filter((s) => s.commands > 0).length,
    },
    totals: { subagents: sum(subagents), skills: sum(skills), commands: sum(commands) },
    subagents, skills, commands,
    projects: [...byProject.values()].filter((p) => p.subagents + p.skills + p.commands > 0)
      .sort((a, b) => (b.subagents + b.skills + b.commands) - (a.subagents + a.skills + a.commands) || a.project.localeCompare(b.project)),
  }
}
