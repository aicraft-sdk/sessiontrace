// Pull request work seen in Bash commands. Only the command text is read, never its result, so a failed
// `gh pr create` still counts as an attempt.

const PR_CREATE_RE = /(?:^|[\s;&|(`])gh\s+pr\s+create\b/
const PR_ARG_RE = /(?:^|[\s;&|(`])gh\s+pr\s+(?:view|diff|checkout|checks|merge|review|edit|comment|close|reopen|ready)\s+(?:#|[^\s|;&]*\/pull\/)?(\d{1,6})\b/g
const PR_URL_RE = /\/pull\/(\d{1,6})\b/g

export function prNumbersIn(command: string): number[] {
  const found = new Set<number>()
  for (const m of command.matchAll(PR_ARG_RE)) found.add(Number(m[1]))
  for (const m of command.matchAll(PR_URL_RE)) found.add(Number(m[1]))
  return [...found]
}


export type PrWork = { created: number; numbers: number[] }

/** PR work in the full text of one Bash command, or undefined when it has none. */
export function prWorkIn(command: string): PrWork | undefined {
  const created = PR_CREATE_RE.test(command) ? 1 : 0
  const numbers = prNumbersIn(command)
  return created || numbers.length ? { created, numbers } : undefined
}

export function mergePrWork(a: PrWork | undefined, b: PrWork | undefined): PrWork | undefined {
  if (!a) return b
  if (!b) return a
  return { created: a.created + b.created, numbers: [...new Set([...a.numbers, ...b.numbers])] }
}
