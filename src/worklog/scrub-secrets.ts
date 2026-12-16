import { isSettingName, secretNameKind } from './scrub-names.js'

// Best-effort secret redaction for the report log writer (split out of scrub.ts): vendor token shapes, private key
// blocks, URL passwords, Authorization headers and NAME=value assignments. Pure functions over strings.

const REDACTED = '[redacted]'

/**
 * A whole private key block (PEM, and PGP's "PRIVATE KEY BLOCK"), header to footer, or to the end of the text when the footer is missing (a truncated
 * paste). Applied before line breaks are collapsed. The body is lazy up to the next footer, and a header without a
 * footer swallows the rest, so adversarial input stays linear.
 */
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g

/**
 * Token shapes that must never reach a log an agent can echo back: replaced, not rejected. BEST EFFORT: it
 * catches the common vendor formats and `key=value` assignments, not every secret an agent might paste
 * (documented in SPEC-0028 and `sessiontrace log --help`).
 */
const SECRET_SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\b[sr]k_(?:live|test)_\w{16,}/g,
  /\bwhsec_\w{20,}/g,
  /\bglpat-[\w-]{20,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bshpat_[a-f0-9]{32}/g,
  /\bya29\.[\w-]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /(?:https?:\/\/)?hooks\.slack\.com\/services\/[\w/-]+/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // The value of an Authorization header, whatever its length; before the generic Bearer rule so it is counted once.
  /(?<=\bAuthorization\s{0,4}:\s{0,4})(?:Basic|Bearer|token)\s+[^\s"']+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  // URL userinfo (any scheme: https, redis, amqp, mongodb+srv...), with or without a user name.
  /(?<=:\/\/)[^\s/@:]*:[^\s/@]+(?=@)/g,
]

// Candidate names contain one of these as a substring; secretNameKind (scrub-names.ts) then decides on words and stems.
const KEYWORD = '(?:password|passwd|passphrase|pwd|pass|secret|token|credentials?|api[_-]?key|key)'
const NAME = `[\\w-]{0,40}${KEYWORD}[\\w-]{0,40}`
// The head of NAME=value / NAME: value, with the name prefixed or suffixed (DB_PASSWORD, client_secret, aws_secret_access_key).
// The name parts are bounded ({0,40}) and anchored at a word boundary so adversarial input stays linear.
const ASSIGNMENT_HEAD = new RegExp(`["']?\\b(${NAME})(["']?)\\s*([=:])\\s*`, 'gi')
// `--token abc`: a secret-named flag followed by its value.
const FLAG_HEAD = new RegExp(`(?<![\\w-])(--${NAME})\\s+(?!-)`, 'gi')
// A quoted value (bounded). Sticky: matched exactly at the cursor.
const QUOTED_AT = /"[^"]{0,2000}"|'[^']{0,2000}'/y
// Sticky twin of ASSIGNMENT_HEAD: does a new `name=` / `"name":` start exactly at the cursor?
const HEAD_AT = new RegExp(ASSIGNMENT_HEAD.source, 'iy')
// Sticky twin of FLAG_HEAD: does a `--name value` flag start exactly at the cursor?
const FLAG_AT = new RegExp(FLAG_HEAD.source, 'iy')
const WHITESPACE_AT = /\s/g
const VALUE_STOPS = `,&;)]}|"'`
const isQuote = (c: string | undefined): boolean => c === '"' || c === "'"

/**
 * Reads the value after a head. A quoted value runs to its matching quote. An UNQUOTED value runs to the next
 * whitespace, except that it stops at one of `,&;)]}|` or a quote when another secret-named head or flag starts right after it
 * (`1&api_key = x`, `true,"password": "x"`, `x,DB_PASSWORD: y`), so that head is evaluated on its own; a delimiter
 * inside a real secret (`password=ab,cd;ef`) stays part of the value, so no tail leaks. A placeholder left by an
 * earlier replacement also ends it (keeps the scrub idempotent). Heads arrive in increasing order, and the end of the
 * current whitespace run, the next placeholder and the next cut are each remembered, so a long run with many
 * rejected heads (`max_tokens=` repeated) is scanned once, not once per head.
 */
class ValueReader {
  private runFrom = 0
  private runEnd = -1
  private cutFrom = 0
  private cutLimit = -1
  private cutAt = -1 // first cut in [cutFrom, cutLimit), or -1
  private holderFrom = 0
  private holderAt = -2 // next placeholder at or after holderFrom, -1 = none, -2 = unknown

  constructor(private readonly text: string) {}

  private runEndFrom(at: number): number {
    if (at >= this.runFrom && at < this.runEnd) return this.runEnd
    WHITESPACE_AT.lastIndex = at
    const w = WHITESPACE_AT.exec(this.text)
    this.runFrom = at
    this.runEnd = w === null ? this.text.length : w.index
    return this.runEnd
  }

  private placeholderFrom(at: number): number {
    const known = this.holderAt !== -2 && at >= this.holderFrom && (this.holderAt === -1 || at <= this.holderAt)
    if (!known) {
      this.holderFrom = at
      this.holderAt = this.text.indexOf(REDACTED, at)
    }
    return this.holderAt === -1 ? this.text.length : this.holderAt
  }

  private firstCut(from: number, limit: number): number {
    const cached = from >= this.cutFrom && (this.cutAt !== -1 ? from <= this.cutAt : limit <= this.cutLimit)
    if (!cached) {
      this.cutFrom = from
      this.cutLimit = limit
      this.cutAt = -1
      for (let i = from; i < limit; i++) {
        const c = this.text[i]!
        if (c === '-' && this.text[i + 1] === '-') {
          FLAG_AT.lastIndex = i // a secret-named flag inside the value (`5|--npm_token x`) is a flag of its own
          if (FLAG_AT.test(this.text)) {
            this.cutAt = i
            break
          }
          continue
        }
        if (!VALUE_STOPS.includes(c)) continue
        const next = isQuote(c) ? i : i + 1
        HEAD_AT.lastIndex = next
        if (HEAD_AT.test(this.text) || this.text.startsWith(REDACTED, next)) {
          this.cutAt = i
          break
        }
      }
    }
    return this.cutAt >= from && this.cutAt < limit ? this.cutAt : -1
  }

  /**
   * True when another secret-named (or kept-setting) head starts exactly at `start`: the head before it has no value of
   * its own (`credentials:` / `PRIVATE_KEY=` followed by the next line's `password:`), so it must not swallow that key.
   * A quote at `start` only counts when it closes the key (`"password":`), not when it opens a quoted value.
   */
  private headStartsAt(start: number, first: string): boolean {
    // A leading delimiter (`credentials=&JWT_SECRET = x`, `pass=,--token x`) belongs to no value either.
    // After the delimiter a placeholder counts too, so the text this produced (`key=&[redacted]`) scrubs to itself.
    if (!isQuote(first) && VALUE_STOPS.includes(first)) {
      if (this.text.startsWith(REDACTED, start + 1) || this.keyStartsAt(start + 1, false)) return true
    }
    return this.keyStartsAt(start, isQuote(first))
  }

  /** A secret-named (or kept-setting) `--flag value` or `name=` / `name:` head starts exactly at `at`. */
  private keyStartsAt(at: number, quoteFirst: boolean): boolean {
    const isName = (name: string): boolean => secretNameKind(name) !== null || isSettingName(name)
    FLAG_AT.lastIndex = at
    const flag = FLAG_AT.exec(this.text) // `private_key=` then `--aws_secret_access_key x`: the flag is not the value
    if (flag !== null && isName((flag[1] ?? '').slice(2))) return true
    HEAD_AT.lastIndex = at
    const m = HEAD_AT.exec(this.text)
    if (m === null || (quoteFirst && (m[2] ?? '') === '')) return false
    // A bare `name:` is a YAML key only when whitespace (or the end) follows the colon: `Password:2024` is a value, not a key.
    if (m[3] === ':' && (m[2] ?? '') === '' && !/\s$/.test(m[0]) && at + m[0].length < this.text.length) return false
    return isName(m[1] ?? '')
  }

  /** The value text starting at `start`, or null when there is none. */
  read(start: number): string | null {
    const first = this.text[start]
    if (first === undefined) return null
    if (this.headStartsAt(start, first)) return null // a value-less parent key: the next head is evaluated on its own
    if (isQuote(first)) {
      QUOTED_AT.lastIndex = start
      const q = QUOTED_AT.exec(this.text)
      if (q !== null) return q[0]
    }
    const holder = this.placeholderFrom(start)
    if (holder === start) return null // already replaced by a vendor shape or an earlier scrub
    const end = Math.min(this.runEndFrom(start), holder)
    const cut = isQuote(first) ? -1 : this.firstCut(start + 1, end)
    return this.text.slice(start, cut === -1 ? end : cut)
  }
}

/** Values that pwd / pass hold without being a secret: a path, a boolean-ish word or a percentage (`pwd: /tmp`, `pass=true`, `pass_rate=98%`). */
const BENIGN_WEAK_VALUE = /^(?:[/~]|\.{1,2}\/|(?:true|false|yes|no|on|off|null|none|0|1)$|\d+(?:\.\d+)?%$)/i

/** A bare `name:` whose "value" is just another word ending in a colon (`credentials:` then `username:` on the next line). */
const KEY_LABEL = /^[a-z][a-z_.-]*:$/

/** Names that are a password word and nothing else: a purely numeric value under one of them is a secret, not a count. */
const PASSWORD_WORDS = new Set(['password', 'passwd', 'pwd', 'passphrase', 'pass', 'secret', 'token'])

/**
 * Value after a bare `name:` (prose often reads "Fixed token: expiry bug"): redacted only when it looks like a secret,
 * i.e. 8+ characters, no spaces, not a plain number ("Tokens: 12,345,678"), and a digit, mixed case or a symbol other than _ . -.
 */
function secretShaped(value: string, name = ''): boolean {
  const v = value.replace(/^["']|["']$/g, '')
  if (PASSWORD_WORDS.has(name.toLowerCase()) && /^\d{6,}$/.test(v)) return true // a numeric password or PIN
  if (v.length < 8 || /\s/.test(v) || /^[\d.,_]+$/.test(v)) return false
  return /\d/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v)) || /[^A-Za-z0-9\s_.-]/.test(v)
}

/**
 * Scan for secret-named heads with an explicit loop, not String.replace: when a name is rejected (a setting such as
 * `max_tokens`, or prose such as `SSH key:`) scanning resumes right AFTER the head, so a real secret later in the
 * rejected value's span (`max_tokens=5&api_key=...`, `{"key":1,"secret":"..."}`) is still evaluated. A matched secret
 * consumes its whole value. Every iteration advances the cursor past a non-empty head, so the work is linear.
 * `decide` returns the replacement for head+value, or null to leave it (and keep scanning inside it).
 */
function redactHeads(text: string, head: RegExp, decide: (m: RegExpExecArray, value: string) => string | null): string {
  head.lastIndex = 0
  let out = ''
  let copied = 0
  const values = new ValueReader(text)
  for (let m = head.exec(text); m !== null; m = head.exec(text)) {
    const headEnd = head.lastIndex
    const value = values.read(headEnd)
    if (value === null || value === '') continue // no value, or already replaced by a vendor shape above
    const replacement = decide(m, value)
    if (replacement === null) continue
    out += text.slice(copied, m.index) + replacement
    copied = headEnd + value.length
    head.lastIndex = copied
  }
  return copied === 0 ? text : out + text.slice(copied)
}

/** Private key blocks first: they span lines, so this runs before line breaks are collapsed. `hit` counts and returns the placeholder. */
export function redactKeyBlocks(text: string, hit: () => string): string {
  return text.replace(PEM_BLOCK, hit)
}

/** Vendor shapes, URL passwords, Authorization values, NAME=value assignments and secret-named flags, on single-line text. */
export function redactSecrets(text: string, hit: () => string): string {
  let t = text
  for (const re of SECRET_SHAPES) t = t.replace(re, hit)
  t = redactHeads(t, ASSIGNMENT_HEAD, (m, value) => {
    const name = m[1] ?? ''
    // `=` and quoted (JSON) keys are assignments; a bare "name: value" may be prose, so it needs the secret word last.
    const loose = m[3] === '=' || (m[2] ?? '') !== ''
    const kind = secretNameKind(name, !loose)
    if (kind === null || (kind === 'weak' && BENIGN_WEAK_VALUE.test(value.replace(/^["']/, '')))) return null
    if (!loose && KEY_LABEL.test(value)) return null // `credentials: username: admin`: the next YAML key, not a value
    return loose || secretShaped(value, name) ? hit() : null
  })
  return redactHeads(t, FLAG_HEAD, (m) => {
    const flag = m[1] ?? ''
    return secretNameKind(flag.slice(2)) === null ? null : `${flag} ${hit()}`
  })
}

export { REDACTED }
