import { describe, it, expect } from 'vitest'
import { PROMPT_VERSION, buildRecapPrompt, recapInputs, recapSignature, recapSignatureInputs, validateRecap } from './recap.js'
import type { ProjectDay, TaskView, TitleKind } from './types.js'

const project = { key: '/fx/proj-a', name: 'proj-a', path: '/fx/proj-a' }

function task(title: string, titleKind: TitleKind, extra: Partial<TaskView> = {}): TaskView {
  return { id: `t-${title}`, kind: 'derived', title, titleKind, status: 'Done', project, sources: ['claude'], firstTs: 1, lastTs: 2, ...extra }
}
function day(tasks: TaskView[]): ProjectDay {
  return { project, activeMs: 60_000, sessions: [], tasks, recap: { status: 'none' } }
}

describe('recapInputs', () => {
  it('first-prompt and fallback titles excluded', () => {
    const pd = day([
      task('Refactor the parser', 'ai-title'),
      task('My raw prompt text', 'first-prompt'),
      task('untitled chat', 'fallback'),
      task('Composer name', 'composer-name'),
      task('Summary title', 'summary'),
      task('Reported title', 'report'),
    ])
    // Same lastTs on every task: the tie breaks by title ascending.
    expect(recapInputs(pd)).toEqual(['Composer name', 'Refactor the parser', 'Reported title', 'Summary title'])
  })

  it('adds report summaries newest first, dedupes, scrubs and caps each item at 120 chars and the list at 30', () => {
    const long = 'x'.repeat(200)
    const pd = day([
      task('Dup', 'ai-title'),
      task('Dup', 'composer-name'),
      task('Ship it', 'report', { kind: 'reported', summaries: ['Wrote the thing', 'Wrote the thing', long], summary: 'ignored when summaries exist' }),
      task('Leaky', 'ai-title', { summary: 'token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 here' }),
    ])
    const out = recapInputs(pd)
    expect(out.filter((s) => s === 'Dup')).toHaveLength(1)
    expect(out.filter((s) => s === 'Wrote the thing')).toHaveLength(1)
    expect(out).toContain('x'.repeat(120))
    expect(out.every((s) => s.length <= 120)).toBe(true)
    expect(out.join('\n')).not.toContain('sk-ant-api03')
    // Recency contract: tasks by lastTs desc (tie: title asc), each task's title then its summaries newest first.
    expect(out.filter((_, i) => i !== 2)).toEqual(['Dup', 'Leaky', 'Ship it', 'x'.repeat(120), 'Wrote the thing'])
    expect(out[2]).toMatch(/^token .* here$/)
    const many = day(Array.from({ length: 50 }, (_, i) => task(`Title ${String(i).padStart(2, '0')}`, 'ai-title')))
    expect(recapInputs(many)).toHaveLength(30)
  })

  it('a summary on a first-prompt task is never sent either', () => {
    const pd = day([task('raw prompt', 'first-prompt', { summary: 'a summary that came from nowhere eligible' })])
    expect(recapInputs(pd)).toEqual([])
  })
})

describe('buildRecapPrompt', () => {
  it('prompt never contains a first-prompt title', () => {
    const pd = day([task('Refactor the parser', 'ai-title'), task('SECRET RAW PROMPT', 'first-prompt')])
    const prompt = buildRecapPrompt('proj-a', recapInputs(pd))
    expect(prompt).toContain('- Refactor the parser')
    expect(prompt).not.toContain('SECRET RAW PROMPT')
  })

  it('asks for exactly one sentence with no numbers, never starts with a dash and scrubs the project name', () => {
    const prompt = buildRecapPrompt('-rf sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', ['A'])
    expect(prompt.startsWith('Write exactly one sentence, at most 30 words, with no numbers, durations or counts and no preamble')).toBe(true)
    expect(prompt.startsWith('-')).toBe(false)
    expect(prompt).not.toContain('sk-ant-api03')
  })
})

describe('recapSignature', () => {
  const sig = (inputs: string[], over: Partial<{ date: string; key: string; cli: 'claude' | 'cursor-agent' }> = {}): string =>
    recapSignature(over.date ?? '2026-09-30', over.key ?? '/fx/proj-a', inputs, over.cli ?? 'claude')

  it('signature changes with a new input, not with reordering', () => {
    expect(sig(['a', 'b'])).toBe(sig(['b', 'a']))
    expect(sig(['a', 'b'])).toBe(sig(['a', 'b', 'a']))
    expect(sig(['a', 'b'])).not.toBe(sig(['a', 'b', 'c']))
  })

  it('depends on date, project, cli and the prompt version', () => {
    const base = sig(['a'])
    expect(sig(['a'], { date: '2026-09-29' })).not.toBe(base)
    expect(sig(['a'], { key: '/fx/proj-b' })).not.toBe(base)
    expect(sig(['a'], { cli: 'cursor-agent' })).not.toBe(base)
    expect(base).toMatch(/^[0-9a-f]{64}$/)
    expect(PROMPT_VERSION).toBe(2)
  })

  it('the project key (not the display name, which differs between a day and a week view) is part of the signature', () => {
    expect(sig(['a'], { key: '/fx/renamed' })).not.toBe(sig(['a']))
  })

  it('depends on the configured model, and is unchanged when none is set', () => {
    const base = recapSignature('2026-09-30', '/fx/proj-a', ['a'], 'claude')
    expect(recapSignature('2026-09-30', '/fx/proj-a', ['a'], 'claude', undefined)).toBe(base)
    expect(recapSignature('2026-09-30', '/fx/proj-a', ['a'], 'claude', 'sonnet')).not.toBe(base)
    expect(recapSignature('2026-09-30', '/fx/proj-a', ['a'], 'claude', 'sonnet')).not.toBe(recapSignature('2026-09-30', '/fx/proj-a', ['a'], 'claude', 'opus'))
  })
})

describe('the signature covers every input, the prompt only the 30 newest (Decision 8)', () => {
  /** n tasks; task i has lastTs i + 10 so a higher i is newer. */
  const busy = (n: number, extra: TaskView[] = []): ProjectDay =>
    day([...Array.from({ length: n }, (_, i) => task(`Title ${String(i).padStart(2, '0')}`, 'ai-title', { lastTs: i + 10 })), ...extra])
  const sigOf = (pd: ProjectDay): string => recapSignature('2026-09-30', project.key, recapSignatureInputs(pd), 'claude')

  it('a 31st item changes the signature though the prompt keeps 30', () => {
    const before = busy(30)
    // A new report on a busy day, older than the 30 shown ones: the prompt is the same, the recap would be stale.
    const after = busy(30, [task('Late report', 'report', { lastTs: 1 })])
    expect(recapInputs(after)).toEqual(recapInputs(before))
    expect(recapSignatureInputs(after)).toHaveLength(31)
    expect(sigOf(after)).not.toBe(sigOf(before))
  })

  it('a change after char 120 changes the signature, the clipped prompt item is the same', () => {
    const head = 'y'.repeat(120)
    const a = day([task(`${head}A`, 'ai-title')])
    const b = day([task(`${head}B`, 'ai-title')])
    expect(recapInputs(a)).toEqual(recapInputs(b))
    expect(sigOf(a)).not.toBe(sigOf(b))
  })

  it('the prompt keeps the 30 newest items, newest first', () => {
    const out = recapInputs(busy(40))
    expect(out).toHaveLength(30)
    expect(out[0]).toBe('Title 39')
    expect(out[29]).toBe('Title 10')
    expect(out).toEqual(Array.from({ length: 30 }, (_, i) => `Title ${String(39 - i).padStart(2, '0')}`))
  })

  it('reordering tasks does not change the signature or the prompt inputs', () => {
    const pd = busy(5)
    const reversed = day([...pd.tasks].reverse())
    expect(sigOf(reversed)).toBe(sigOf(pd))
    expect(recapInputs(reversed)).toEqual(recapInputs(pd))
  })

  it('a missing or NaN lastTs sorts as 0: the prompt inputs are identical under every input order', () => {
    // With a raw `b.lastTs - a.lastTs` a NaN makes the comparator inconsistent: m < x (title), z < m? (title a < m), x < z (lastTs): a cycle.
    const tasks = [
      task('x', 'ai-title', { lastTs: 10 }),
      task('m', 'ai-title', { lastTs: Number.NaN }),
      task('a', 'ai-title', { lastTs: 5 }),
      task('q', 'ai-title', { lastTs: undefined as unknown as number }),
    ]
    const perms = (xs: TaskView[]): TaskView[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])))
    const outs = new Set(perms(tasks).map((p) => JSON.stringify(recapInputs(day(p)))))
    expect([...outs]).toEqual([JSON.stringify(['x', 'a', 'm', 'q'])])
  })

  it('signature inputs are scrubbed, deduped, sorted, never clipped, and exclude first-prompt titles', () => {
    const long = 'z'.repeat(200)
    const pd = day([task('B', 'ai-title'), task('B', 'report'), task('A', 'ai-title', { summary: long }), task('raw', 'first-prompt')])
    expect(recapSignatureInputs(pd)).toEqual(['A', 'B', long])
  })
})

describe('validateRecap', () => {
  const ok = (raw: string, inputs: string[] = []): string | null => {
    const v = validateRecap(raw, inputs)
    return v.ok ? v.text : null
  }

  it('validator keeps first sentence', () => {
    expect(ok('Refactored the parser. Then did other things.')).toBe('Refactored the parser.')
    expect(ok('  "Refactored the parser"  ')).toBe('Refactored the parser')
    expect(ok('Fixed it!\nSecond line.')).toBe('Fixed it!')
    const curly = (s: string): string => String.fromCodePoint(0x201c) + s + String.fromCodePoint(0x201d)
    expect(ok(curly('Refactored the parser.'))).toBe('Refactored the parser.')
    // An apostrophe at the end is not a wrapping quote.
    expect(ok("Tidied the users' cache.")).toBe("Tidied the users' cache.")
  })

  it('validator rejects invented digits but accepts digit runs present in the inputs', () => {
    expect(validateRecap('Fixed 3 bugs in the parser.', ['Fix parser'])).toEqual({ ok: false, reason: 'invented number' })
    expect(ok('Shipped v2 of the parser.', ['Parser v2 release'])).toBe('Shipped v2 of the parser.')
    expect(validateRecap('Shipped v2 of the parser.', ['Parser v3 release'])).toEqual({ ok: false, reason: 'invented number' })
  })

  it('validator rejects > 240 chars', () => {
    expect(validateRecap(`${'a'.repeat(241)}.`, [])).toEqual({ ok: false, reason: 'too long' })
    expect(ok(`${'a'.repeat(238)}.`)).toHaveLength(239)
  })

  it('rejects empty output and scrubs secrets from accepted output', () => {
    expect(validateRecap('   ', [])).toEqual({ ok: false, reason: 'empty' })
    expect(validateRecap('""', [])).toEqual({ ok: false, reason: 'empty' })
    const v = validateRecap('Rotated sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 today.', [])
    expect(v.ok ? v.text : '').not.toContain('sk-ant-api03')
  })
})
