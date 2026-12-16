// Static scan used by worklog/env-isolation.spec.ts: what a source file reads from the home directory and the
// tokentracker data-dir variables. Pure functions over source text, so home-scan.spec.ts can feed them variants.

/** A `/` after one of these starts a regex literal; after an identifier, a number or `)` it is a division. */
const REGEX_CAN_FOLLOW = '(,=:[!&|?{};+-*%<>~^'

/**
 * Source text without block and line comments. A small scanner, not a regex pass: it skips over string, template and
 * regex literals, so a `/*` inside `'**\/*.ts'` or a `//` inside a URL string never swallows the code after it.
 */
export function stripComments(src: string): string {
  let out = ''
  let prev = '' // last significant character emitted
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i] as string
    const d = src[i + 1]
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      out += ' '
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') j++
        else if (c !== '`' && src[j] === '\n') break
        j++
      }
      out += src.slice(i, j + 1)
      prev = c
      i = j + 1
      continue
    }
    if (c === '/' && (prev === '' || REGEX_CAN_FOLLOW.includes(prev))) {
      let j = i + 1
      let inClass = false
      while (j < n && src[j] !== '\n') {
        const r = src[j]
        if (r === '\\') j++
        else if (r === '[') inClass = true
        else if (r === ']') inClass = false
        else if (r === '/' && !inClass) break
        j++
      }
      out += src.slice(i, j + 1)
      prev = '/'
      i = j + 1
      continue
    }
    out += c
    if (!/\s/.test(c)) prev = c
    i++
  }
  return out
}

export type HomeScan = {
  /** Occurrences of the identifier `homedir` (calls, imports, aliases, `.call`, bracket access). */
  homedir: number
  /** `userInfo` mentions (os.userInfo().homedir is another way to the home directory). */
  userInfo: number
  /** Reads of HOME / USERPROFILE / XDG_* from any env object (a name `env`, an alias of process.env, destructuring). */
  envHome: boolean
  /** `.cache` / `.config` path pieces that can build a tokentracker data dir. */
  pathPieces: boolean
}

const KEY = '(?:HOME|USERPROFILE|XDG_[A-Z_]+)'
const QUOTE = '[\'"`]'

export function scanHome(source: string): HomeScan {
  const text = stripComments(source)
  const aliases = [...text.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(?:process\.)?env\s*(?:[;\n]|$)/g)].map((m) => m[1] as string)
  const readsKey = (base: string): RegExp => new RegExp(`\\b${base}\\b\\s*(?:\\.\\s*${KEY}\\b|\\[\\s*${QUOTE}${KEY}${QUOTE}\\s*\\])`)
  const destructures = (base: string): RegExp => new RegExp(`\\{[^{}]*\\b${KEY}\\b[^{}]*\\}\\s*=\\s*(?:[\\w.]*\\.)?${base}\\b`)
  const bases = ['env', ...aliases]
  const envHome = bases.some((b) => readsKey(b).test(text) || destructures(b).test(text))
  const appNameString = new RegExp(`${QUOTE}(?:tokentracker|sessiontrace)${QUOTE}`).test(text)
  const cacheOrConfigToken = new RegExp(`${QUOTE}\\.(?:cache|config)${QUOTE}`).test(text)
  return {
    homedir: [...text.matchAll(/\bhomedir\b/g)].length,
    userInfo: [...text.matchAll(/\buserInfo\b/g)].length,
    envHome,
    pathPieces:
      (appNameString && cacheOrConfigToken) ||
      new RegExp(`${QUOTE}\\.(?:cache|config)${QUOTE}\\s*,\\s*${QUOTE}(?:tokentracker|sessiontrace)${QUOTE}`).test(text) ||
      new RegExp(`${QUOTE}\\.(?:cache|config)/(?:tokentracker|sessiontrace)`).test(text) ||
      /(?<!~)\/\.(?:cache|config)\/(?:tokentracker|sessiontrace)/.test(text),
  }
}
