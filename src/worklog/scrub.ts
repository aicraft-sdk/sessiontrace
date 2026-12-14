import { REDACTED, redactKeyBlocks, redactSecrets } from './scrub-secrets.js'

// Text sanitizing for the report log writer (split out of store.ts, Decision 1 size rule): control, bidi and invisible
// characters, line breaks and best-effort secret redaction (scrub-secrets.ts). Pure functions over strings.

const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g
const ANSI_OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g
const ANSI_OTHER = /\u001b[@-Z\\-_]/g
const LINE_BREAKS = /[\r\n\t\u000b\u000c\u0085\u2028\u2029]+/g
// Characters that render as nothing or reorder text: C0/C1 controls and DEL, soft hyphen, Arabic letter mark,
// Hangul and Mongolian fillers, zero-width/direction marks (this includes ZWJ/ZWNJ, so emoji sequences fall
// apart into their parts: accepted), bidi embeddings/overrides/isolates, invisible operators, variation
// selectors, BOM and the Unicode tag block. Built from code points (not written escapes) so the source stays
// plain ASCII and the ranges are reviewable as numbers.
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x115f, 0x115f], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069], [0x3164, 0x3164],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xe0000, 0xe007f],
]
const invisibleClass = `[${INVISIBLE_RANGES.map(([lo, hi]) => String.fromCodePoint(lo) + (hi > lo ? `-${String.fromCodePoint(hi)}` : '')).join('')}]`
const INVISIBLE = new RegExp(invisibleClass, 'gu')
const HAS_INVISIBLE = new RegExp(invisibleClass, 'u')

/** Line breaks are control characters too, but they turn into spaces later (LINE_BREAKS), so the early strip keeps them. */
const keepBreaks = (ch: string): string => (/[\r\n\t\u000b\u000c\u0085]/.test(ch) ? ch : '')

/** True when `s` holds a control, bidi or otherwise invisible character (paths with one are rejected, never cleaned). */
export function hasInvisible(s: string): boolean {
  return HAS_INVISIBLE.test(s)
}

/** Text cleaned by cleanText plus how many secret-looking values it replaced (the CLI reports the count on stderr). */
export function scrubText(raw: string): { text: string; redacted: number } {
  let redacted = 0
  const hit = (): string => {
    redacted++
    return REDACTED
  }
  // Key blocks span lines: they go before the line breaks are collapsed, after escapes AND invisible characters are
  // stripped (so neither a coloured paste nor a zero-width character inside the BEGIN header slips past the match).
  const plain = raw.replace(ANSI_CSI, '').replace(ANSI_OSC, '').replace(ANSI_OTHER, '').replace(INVISIBLE, keepBreaks)
  let t = redactKeyBlocks(plain, hit)
  t = t.replace(LINE_BREAKS, ' ').replace(INVISIBLE, '').normalize('NFC')
  t = redactSecrets(t, hit)
  return { text: t.replace(/ {2,}/g, ' ').trim(), redacted }
}

/** One line of plain text: escapes, controls and line breaks removed, NFC-normalized, secret shapes redacted, whitespace collapsed. */
export function cleanText(raw: string): string {
  return scrubText(raw).text
}
