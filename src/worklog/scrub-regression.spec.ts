import { describe, it, expect } from 'vitest'
import { cleanText, scrubText } from './scrub.js'
import { KNOWN_GAPS, MUST_KEEP, MUST_REDACT } from '../__fixtures__/worklog/redaction-corpus.js'

// Regression guard: the corpus is what the first redaction rule caught. A narrower rule that stops catching one of
// these fails here, so narrowing cannot happen silently.
describe('redaction regression corpus', () => {
  it.each(MUST_REDACT.map((c) => [c.input, c] as const))('redacts %j', (_i, c) => {
    const r = scrubText(c.input)
    expect(r.text).not.toContain(c.secret)
    expect(r.text).toContain('[redacted]')
    expect(r.redacted).toBeGreaterThanOrEqual(1)
    if (c.keep !== undefined) expect(r.text).toContain(c.keep)
  })

  it.each(MUST_KEEP)('keeps %j verbatim', (raw) => {
    expect(cleanText(raw)).toBe(raw)
  })
})

describe('redaction stays linear', () => {
  it.each([
    ['one long word', 'a'.repeat(4000)],
    ['repeated keyword', 'token'.repeat(800)],
    ['repeated key', 'key'.repeat(1300)],
    ['hyphenated keyword runs', 'token-'.repeat(660)],
    ['hyphenated key runs', 'api-key-'.repeat(500)],
    ['unterminated quotes', 'password="'.repeat(400)],
    ['colons and spaces', 'secret: '.repeat(500)],
    ['equals chain', 'api_key='.repeat(500)],
    ['pass chain', 'pass_'.repeat(800)],
  ])('adversarial input (%s) takes under 50 ms', (_n, raw) => {
    const t0 = performance.now()
    cleanText(raw)
    expect(performance.now() - t0).toBeLessThan(50)
  })

  const K64 = 64 * 1024
  const fill = (unit: string): string => unit.repeat(Math.ceil(K64 / unit.length)).slice(0, K64)
  it.each(['max_tokens=', 'api_key=,', 'tokenizer=a&', 'password=a;', 'pass:x;', '"pass":1,', 'key=)', 'token='])(
    '64 KiB of %j takes under 500 ms',
    (unit) => {
      const raw = fill(unit)
      const t0 = performance.now()
      cleanText(raw)
      expect(performance.now() - t0).toBeLessThan(500)
    },
  )
})

describe('redaction is idempotent and counts placeholders', () => {
  it.each(MUST_REDACT.map((c) => [c.input] as const))('on %j', (input) => {
    const once = scrubText(input)
    const twice = scrubText(once.text)
    expect(twice.text).toBe(once.text)
    expect(once.text.split('[redacted]').length - 1).toBe(once.redacted)
  })
})

describe('known gaps (pre-existing, documented in SPEC-0028)', () => {
  it.each(KNOWN_GAPS.map((c) => [c.input, c] as const))('still leaks %j (move it to MUST_REDACT when fixed)', (_i, c) => {
    expect(scrubText(c.input).text).toContain(c.secret)
  })
})
