import { describe, it, expect } from 'vitest'
import { cleanText, scrubText } from './store.js'

// Assignment-shaped secrets (review round P4-remfix-2, M4): prefixed names are covered, and prose that merely
// mentions a secret word ("Fixed token: expiry bug") is left alone.
describe('assignment redaction', () => {
  it.each([
    ['DB_PASSWORD=hunter2hunter2', 'set [redacted] now', 'set DB_PASSWORD=hunter2hunter2 now'],
    ['GITHUB_TOKEN=abc', 'run [redacted] now', 'run GITHUB_TOKEN=abc now'],
    ['client_secret=xyz', 'cfg [redacted] ok', 'cfg client_secret=xyz ok'],
    ['AWS_SECRET_ACCESS_KEY', 'env [redacted] ok', 'env AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG ok'],
    ['password with two words', 'login [redacted] ok', 'login password="two words" ok'],
    ['single-quoted value', 'login [redacted] ok', "login secret='a b' ok"],
    ['flag with a separate value', 'run tool --token [redacted] now', 'run tool --token abc now'],
    ['JSON token', 'body {[redacted]}', 'body {"token":"abc"}'],
    ['JSON password with a space and a short value', 'body {[redacted]}', 'body {"password": "x"}'],
    ['colon with a secret-shaped value', 'env [redacted] here', 'env TOKEN: abc123xyz here'],
    ['colon with a mixed-case value', 'got [redacted] here', 'got api_key: AbCdEfGhIj here'],
    ['colon with a symbol value', 'got [redacted] here', 'got secret: ab#cdefgh here'],
    ['spaced equals', 'config [redacted] end', 'config api_key = zzz999 end'],
  ])('%s is redacted', (_name, want, raw) => {
    expect(cleanText(raw)).toBe(want)
  })

  it.each([
    'Fixed token: expiry bug',
    'secret: sauce',
    'api_key: rotation',
    'password: reset flow',
    'rotated the token. Next: password policy',
    'token: refresh-flow',
  ])('prose %j is left alone', (raw) => {
    expect(cleanText(raw)).toBe(raw)
  })

  it('counts every redaction', () => {
    expect(scrubText('a DB_PASSWORD=hunter2hunter2 and sk-' + 'a1B2c3D4e5'.repeat(3) + ' and token: expiry').redacted).toBe(2)
    expect(scrubText('nothing here').redacted).toBe(0)
  })

  it('an already redacted value is not counted twice', () => {
    expect(scrubText('password=sk-' + 'a1B2c3D4e5'.repeat(3))).toEqual({ text: 'password=[redacted]', redacted: 1 })
  })

  it.each([
    ['one long word', 'a'.repeat(4000)],
    ['repeated keyword', 'token'.repeat(800)],
    ['hyphenated keyword runs', 'token-'.repeat(660)],
    ['unterminated quotes', 'password="'.repeat(400)],
    ['colons and spaces', 'secret: '.repeat(500)],
    ['equals chain', 'api_key='.repeat(500)],
  ])('stays linear on adversarial input (%s)', (_name, raw) => {
    const t0 = performance.now()
    cleanText(raw)
    expect(performance.now() - t0).toBeLessThan(50)
  })
})
