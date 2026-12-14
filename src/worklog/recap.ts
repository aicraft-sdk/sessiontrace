import { createHash } from 'node:crypto'
import type { ProjectDay, TaskView, TitleKind } from './types.js'
import type { RecapCli } from './recap-cli.js'
import { cleanText } from './scrub.js'

// Recap prompt, signature and output validation (Decisions 11 and 15, BC-7).
// Pure: no I/O, no clock. Everything that leaves the process goes through
// cleanText (secret redaction) and only eligible titles and report summaries are
// ever included; the model's output is validated before it is cached or served.

/** 2: the signature covers the full input set and the project key (a v1 store entry misses once and re-runs). */
export const PROMPT_VERSION = 2

/** Title kinds that are generated or written for display; first-prompt and fallback titles are raw prompt text and are never sent. */
const ELIGIBLE: ReadonlySet<TitleKind> = new Set<TitleKind>(['ai-title', 'composer-name', 'summary', 'report'])
const MAX_ITEM_CHARS = 120
const MAX_ITEMS = 30
export const MAX_RECAP_CHARS = 240
const MAX_NAME_CHARS = 80

const clip = (s: string, max: number): string => Array.from(s).slice(0, max).join('')

/** True for the title kinds that may be sent to a model (and, on a Week row, shown as the recap fallback). */
export const isEligibleTitleKind = (kind: TitleKind): boolean => ELIGIBLE.has(kind)

/** The eligible items of a day in recency order: tasks by lastTs desc (tie: title asc), each task's title then its summaries newest first. Raw text. */
function eligibleItems(day: ProjectDay): string[] {
  // A missing or NaN lastTs counts as 0, so the comparator stays a total order whatever the input order.
  const ts = (t: TaskView): number => (Number.isFinite(t.lastTs) ? t.lastTs : 0)
  const byRecency = (a: TaskView, b: TaskView): number => ts(b) - ts(a) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0)
  return day.tasks
    .filter((t) => ELIGIBLE.has(t.titleKind))
    .sort(byRecency)
    .flatMap((t) => {
      // merge.ts pushes summaries oldest first.
      const summaries = t.summaries && t.summaries.length > 0 ? [...t.summaries].reverse() : t.summary ? [t.summary] : []
      return [t.title, ...summaries]
    })
}

/**
 * What the prompt and the validator see: eligible items of the newest tasks first, scrubbed, at most 120 chars, deduped
 * keeping the first, at most 30 (the recency cut: a busy day keeps its newest work, not its alphabetical head).
 */
export function recapInputs(day: ProjectDay): string[] {
  const out = new Set<string>()
  for (const raw of eligibleItems(day)) {
    const text = clip(cleanText(raw), MAX_ITEM_CHARS).trim()
    if (text.length > 0) out.add(text)
  }
  return [...out].slice(0, MAX_ITEMS)
}

/** What the signature covers: every eligible item, scrubbed, NOT clipped and NOT cut, deduped and sorted (a change the prompt cannot show still invalidates the recap). */
export function recapSignatureInputs(day: ProjectDay): string[] {
  const out = new Set<string>()
  for (const raw of eligibleItems(day)) {
    const text = cleanText(raw).trim()
    if (text.length > 0) out.add(text)
  }
  return [...out].sort()
}

/** The prompt always starts with a fixed word, so as the last argv entry it can never be parsed as a flag. */
export function buildRecapPrompt(projectName: string, inputs: readonly string[]): string {
  const name = clip(cleanText(projectName), MAX_NAME_CHARS) || 'the project'
  return [
    'Write exactly one sentence, at most 30 words, with no numbers, durations or counts and no preamble, that recaps what was worked on in the project "' + name + '" from these task notes:',
    ...inputs.map((i) => `- ${i}`),
  ].join('\n')
}

/**
 * BC-7: sha256 over the prompt version, CLI, date, project key and the sorted, deduped FULL input set (see
 * recapSignatureInputs). The key (the absolute project root) is stable; the display NAME is not signed, because it is
 * disambiguated over the projects of each request (one day for day.json, a week for week.json) and would differ between them: a new report changes it, reordering does not. A configured model is part of it too (a
 * different model rewrites the sentence); with none set the hash has no model field.
 */
export function recapSignature(date: string, projectKey: string, allInputs: readonly string[], cli: RecapCli, model?: string): string {
  const sorted = [...new Set(allInputs)].sort()
  return createHash('sha256').update(JSON.stringify({ v: PROMPT_VERSION, cli, ...(model !== undefined ? { model } : {}), date, projectKey, inputs: sorted })).digest('hex')
}

export type RecapVerdict = { ok: true; text: string } | { ok: false; reason: 'empty' | 'too long' | 'invented number' }

// ASCII quotes and backtick plus the curly double and single quotes (U+201C, U+201D, U+2018, U+2019).
const QUOTES = '"\'`' + String.fromCodePoint(0x201c, 0x201d, 0x2018, 0x2019)
const wrapped = (s: string): boolean => s.length >= 2 && QUOTES.includes(s[0]!) && QUOTES.includes(s[s.length - 1]!)
const digitRuns = (s: string): string[] => s.match(/\d+/g) ?? []

/** Scrubbed first sentence of the model output, at most 240 chars, and every digit run in it must come from the inputs. */
export function validateRecap(raw: string, inputs: readonly string[]): RecapVerdict {
  let text = cleanText(raw)
  if (wrapped(text)) text = text.slice(1, -1).trim()
  const first = /^(.*?[.!?])(?=\s|$)/.exec(text)
  if (first) text = first[1]!
  if (text.length === 0) return { ok: false, reason: 'empty' }
  if (text.length > MAX_RECAP_CHARS) return { ok: false, reason: 'too long' }
  const known = new Set(inputs.flatMap(digitRuns))
  if (digitRuns(text).some((d) => !known.has(d))) return { ok: false, reason: 'invented number' }
  return { ok: true, text }
}
