import { describe, it, expect } from 'vitest'
import { cleanText, scrubText } from './store.js'

// Private key blocks are redacted whole (header, body and footer), more vendor shapes, and the keyword rule that
// separates `tokenizer=cl100k` (a setting) from `GITHUB_TOKEN=...` (a secret). Fixture secrets are built from
// pieces so no secret scanner mistakes this file for a leak.
const BODY = ['MIIEowIBAAKCAQEA', 'x7Qk2LmN0pZ9aBcDeFgHiJkL', 'Zk3+/RtUvWxYz0123456789=='].join('\n')
const pem = (kind: string, body = BODY): string => `-----BEGIN ${kind}-----\n${body}\n-----END ${kind}-----`

describe('private key blocks', () => {
  it.each(['RSA PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'DSA PRIVATE KEY'])('a full %s is redacted from header to footer', (kind) => {
    const r = scrubText(`my key:\n${pem(kind)}\nthanks`)
    expect(r).toEqual({ text: 'my key: [redacted] thanks', redacted: 1 })
  })

  it('no byte of the key body survives, however the text is wrapped', () => {
    const out = cleanText(`a ${pem('RSA PRIVATE KEY')} b`)
    expect(out).toBe('a [redacted] b')
    expect(cleanText(pem('RSA PRIVATE KEY').replace(/\n/g, '\r\n'))).toBe('[redacted]')
    expect(cleanText(pem('RSA PRIVATE KEY').replace(/\n/g, ' '))).toBe('[redacted]')
  })

  it.each([
    ['no END line', `before\n-----BEGIN OPENSSH PRIVATE KEY-----\n${BODY}`, 'before [redacted]'],
    ['cut inside the body', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKC', '[redacted]'],
    ['header only', 'key -----BEGIN EC PRIVATE KEY-----', 'key [redacted]'],
  ])('a truncated key (%s) is redacted to the end of the text', (_n, raw, want) => {
    expect(scrubText(raw)).toEqual({ text: want, redacted: 1 })
  })

  it('two keys count twice and the text between them survives', () => {
    expect(scrubText(`${pem('RSA PRIVATE KEY')} and ${pem('EC PRIVATE KEY')} end`)).toEqual({ text: '[redacted] and [redacted] end', redacted: 2 })
  })

  it('a public key block is left alone', () => {
    const pub = '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0C\n-----END PUBLIC KEY-----'
    expect(cleanText(pub)).toBe('-----BEGIN PUBLIC KEY----- MFkwEwYHKoZIzj0C -----END PUBLIC KEY-----')
  })

  it.each([
    ['a zero-width space in the header', 0x200b],
    ['a right-to-left override in the header', 0x202e],
    ['a soft hyphen in the header', 0xad],
    ['a BOM in the header', 0xfeff],
  ])('%s does not bypass the key block rule', (_n, cp) => {
    const ch = String.fromCodePoint(cp)
    const raw = `-----BEGIN RSA ${ch}PRIVATE KEY-----\n${BODY}\n-----END RSA PRIV${ch}ATE KEY-----`
    expect(scrubText(raw)).toEqual({ text: '[redacted]', redacted: 1 })
  })

  it('a PGP private key block is redacted from header to footer', () => {
    const raw = `x\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: X\n\n${BODY}\n-----END PGP PRIVATE KEY BLOCK-----\ny`
    expect(scrubText(raw)).toEqual({ text: 'x [redacted] y', redacted: 1 })
    expect(scrubText('-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOY')).toEqual({ text: '[redacted]', redacted: 1 })
  })

  it('stays linear on many unterminated headers', () => {
    const t0 = performance.now()
    cleanText('-----BEGIN RSA PRIVATE KEY-----\n'.repeat(2000))
    expect(performance.now() - t0).toBeLessThan(100)
  })
})

describe('more vendor shapes', () => {
  const A = (n: number, ch = 'a1B2c3D4e5'): string => ch.repeat(Math.ceil(n / ch.length)).slice(0, n)
  it.each([
    ['AWS temporary key', `use ${'ASIA'}${'ABCDEFGHIJKLMNOP'} now`],
    ['Stripe webhook secret', `use ${'whsec'}_${A(24)} now`],
    ['GitLab token', `use ${'glpat'}-${A(24, 'aB3-')} now`],
    ['Hugging Face token', `use ${'hf'}_${A(34)} now`],
    ['Shopify token', `use ${'shpat'}_${'0123456789abcdef'.repeat(2)} now`],
    ['Google OAuth token', `use ${'ya29'}.${A(30, 'aB3_-')} now`],
    ['Slack webhook', `post to https://hooks.slack.com/services/${'T0123ABCD'}/${'B0123ABCD'}/${A(24)} now`],
    ['Slack webhook without a scheme', `post to hooks.slack.com/services/${'T0123ABCD'}/${'B0123ABCD'}/${A(24)} now`],
  ])('%s is redacted', (_n, raw) => {
    const r = scrubText(raw)
    expect(r.redacted).toBe(1)
    expect(r.text).toMatch(/^(use|post to) \[redacted\] now$/)
  })

  it.each([
    ['Basic', `Authorization: Basic ${'dXNlcjpwYXNz'}`, 'Authorization: [redacted]'],
    ['Bearer short', 'Authorization: Bearer abc123', 'Authorization: [redacted]'],
    ['token scheme', `authorization: token ${'ghs'}abc123`, 'authorization: [redacted]'],
  ])('an Authorization header (%s) loses its value', (_n, raw, want) => {
    expect(scrubText(raw)).toEqual({ text: want, redacted: 1 })
  })

  it('a long Bearer value in a header counts once', () => {
    expect(scrubText(`Authorization: Bearer ${'a1B2c3D4e5'.repeat(3)}`)).toEqual({ text: 'Authorization: [redacted]', redacted: 1 })
  })

  it.each([
    ['redis with an empty user', 'redis://:s3cretpass@cache:6379/0', 'redis://[redacted]@cache:6379/0'],
    ['redis with a user', 'redis://default:s3cretpass@cache:6379', 'redis://[redacted]@cache:6379'],
    ['amqp', 'amqp://guest:guest@mq:5672/', 'amqp://[redacted]@mq:5672/'],
    ['mongodb+srv', 'mongodb+srv://app:p4ss@cluster0.example.net/db', 'mongodb+srv://[redacted]@cluster0.example.net/db'],
  ])('URL userinfo: %s', (_n, raw, want) => {
    expect(cleanText(raw)).toBe(want)
  })

  it.each([
    ['MYSQL_PWD', 'run MYSQL_PWD=hunter2 mysql -u root', 'run [redacted] mysql -u root'],
    ['credentials assignment', 'set credentials=abc123 now', 'set [redacted] now'],
    ['AWS_CREDENTIALS', 'set AWS_CREDENTIALS=abc123 now', 'set [redacted] now'],
  ])('%s is redacted', (_n, raw, want) => {
    expect(cleanText(raw)).toBe(want)
  })
})

describe('secret names versus settings that merely contain the word', () => {
  it.each([
    'tokenizer=cl100k',
    'password_min_length=12',
    'max_tokens=4096',
    '--tokenizer cl100k',
    'token_count=5',
    'secretary=Ana',
  ])('%j is a setting, not a secret, and is kept', (raw) => {
    expect(cleanText(raw)).toBe(raw)
  })

  it.each([
    ['DB_PASSWORD=x1', '[redacted]'],
    ['GITHUB_TOKEN=x1', '[redacted]'],
    ['client_secret=x1', '[redacted]'],
    ['accessToken=x1', '[redacted]'],
    ['x-api-key=x1', '[redacted]'],
    ['apiKey=x1', '[redacted]'],
    ['secret_key=x1', '[redacted]'],
    ['AWS_SECRET_ACCESS_KEY=x1', '[redacted]'],
    ['PASSWORD_FILE=/run/s', '[redacted]'],
    ['run --password hunter2', 'run --password [redacted]'],
  ])('%j is still redacted', (raw, want) => {
    expect(cleanText(raw)).toBe(want)
  })
})
